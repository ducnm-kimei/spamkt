// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../app/(main)/(app)/kho/cai-dat/page';
import StockPage from '../app/(main)/(app)/kho/ton/page';
import { MinLevelsPanel } from '../components/inventory/min-levels-panel';
import type { operations } from '../lib/api/schema';
import { useAuthSession } from '../lib/auth/auth-provider';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
import { buildMinLevelsBody } from '../lib/inventory/min-level-form';
import type { Product } from '../lib/inventory/products';
import { projectStockMinimumRows } from '../lib/inventory/stock-minimum-view';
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

const navigation = vi.hoisted(() => ({ path: '/kho/cai-dat' }));
vi.mock('next/navigation', () => ({ usePathname: () => navigation.path }));
type PanelProps = Readonly<{ me: Me; embedded?: boolean }>;
function loadPanel(): Promise<ComponentType<PanelProps>> {
  return Promise.resolve(MinLevelsPanel);
}

type MinPage = operations['listMinLevels']['responses'][200]['content']['application/json'];
type MinResult = operations['putMinLevels']['responses'][200]['content']['application/json'];
type MinBody = operations['putMinLevels']['requestBody']['content']['application/json'];
type Settings = operations['getInventorySettings']['responses'][200]['content']['application/json'];
type Alerts = operations['listInventoryAlerts']['responses'][200]['content']['application/json'];
const ALL = { all: true, branchIds: [], own: false, assigned: false };
const BRANCH = { ...ALL, all: false, branchIds: [uid(2)] };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const reader: Me = { ...owner, isOwner: false, permissions: { 'inventory.view': ALL } };
const warehouse: Warehouse = {
  id: uid(40),
  branchId: uid(2),
  name: 'Kho Q1',
  status: 'active',
  isDefault: true,
  archivedAt: null,
  version: 3,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const otherWarehouse: Warehouse = { ...warehouse, id: uid(41), branchId: uid(3), name: 'Kho Q3' };
const central: Warehouse = { ...warehouse, id: uid(42), branchId: null, name: 'Kho tổng' };
const archivedWarehouse: Warehouse = {
  ...warehouse,
  id: uid(43),
  name: 'Kho cũ',
  status: 'archived',
  archivedAt: warehouse.createdAt,
};
const product: Product = {
  id: uid(60),
  code: 'VT-01',
  name: 'Vật tư chưa nhập',
  imageUrl: null,
  hasImage: false,
  kind: 'consumable',
  baseUnit: 'ml',
  category: null,
  status: 'active',
  archivedAt: null,
  version: 1,
  units: [],
  createdAt: warehouse.createdAt,
  updatedAt: warehouse.updatedAt,
};
const retail: Product = {
  ...product,
  id: uid(61),
  code: 'SP-02',
  name: 'Kem bán lẻ trang hai',
  kind: 'retail',
};
const archivedProduct: Product = {
  ...product,
  id: uid(62),
  code: 'SP-CU',
  name: 'Sản phẩm cũ',
  status: 'archived',
  archivedAt: warehouse.createdAt,
};
const level: MinPage['items'][number] = {
  warehouseId: warehouse.id,
  productId: product.id,
  productCode: product.code,
  productName: product.name,
  baseUnit: product.baseUnit,
  minQuantity: '10.000',
  version: 4,
};
const initialSettings: Settings = {
  autoDeductEnabled: false,
  autoDeductEnabledAt: null,
  expiryAlertDays: 30,
  requireSecondApprover: false,
  version: 0,
};
const noAlerts: Alerts = {
  items: [],
  nextCursor: null,
  counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 },
};
const canonicalMinimumCases: {
  name: string;
  minQuantity: string;
  input: string | null;
  expected: string;
}[] = [
  {
    name: 'canonical 10.500 without retyping',
    minQuantity: '10.500',
    input: null,
    expected: '10.500',
  },
  {
    name: 'canonical 10.000 without retyping',
    minQuantity: '10.000',
    input: null,
    expected: '10.000',
  },
  {
    name: 'localized 20,500 after loading 10.500',
    minQuantity: '10.500',
    input: '20,500',
    expected: '20.500',
  },
];
function setup(
  options: {
    me?: () => Me;
    levels?: (call: Call) => Response | Promise<Response>;
    write?: (call: Call) => Response | Promise<Response>;
    products?: (call: Call) => Response | Promise<Response>;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(options.me?.() ?? owner);
    if (call.method !== 'GET') return options.write?.(call) ?? problem(404, 'NOT_FOUND');
    if (call.path === '/inventory/warehouses')
      return json({
        items:
          new URLSearchParams(call.search).get('limit') === '1'
            ? [warehouse]
            : [warehouse, otherWarehouse, central, archivedWarehouse],
        nextCursor: null,
      });
    if (call.path === '/inventory/settings') return json(initialSettings);
    if (call.path === '/inventory/min-levels')
      return options.levels?.(call) ?? json({ items: [], nextCursor: null } satisfies MinPage);
    if (call.path === '/inventory/products')
      return options.products?.(call) ?? json({ items: [product, retail], nextCursor: null });
    if (call.path === '/inventory/balances') return json({ items: [], nextCursor: null });
    if (call.path === '/inventory/alerts') return json(noAlerts);
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((call) => call.method !== 'GET');
const reads = (calls: Call[]) =>
  calls.filter((call) => call.method === 'GET' && call.path === '/inventory/min-levels');
const dialog = () => within(screen.getByRole('dialog', { name: /mức tối thiểu/i }));
const quantity = () => dialog().getByLabelText(/(?:số lượng|mức) tối thiểu/i) as HTMLInputElement;
const submit = () => dialog().getByRole('button', { name: /^Lưu(?: mức tối thiểu)?$/i });
async function renderPanel(me = owner, client?: QueryClient) {
  const Panel = await loadPanel();
  return renderScreen(<Panel me={me} embedded />, client);
}
async function openCreate(warehouseId = warehouse.id, productId = product.id) {
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Cấu hình mức tối thiểu' }));
  await user.selectOptions(await dialog().findByRole('combobox', { name: /^Kho$/i }), warehouseId);
  await dialog().findByRole('option', {
    name: new RegExp(productId === retail.id ? retail.code : product.code),
  });
  await user.selectOptions(dialog().getByRole('combobox', { name: /^Sản phẩm$/i }), productId);
  return user;
}
async function openExisting(name = product.name) {
  const user = userEvent.setup();
  await user.click(
    await screen.findByRole('button', { name: new RegExp(`Sửa mức tối thiểu.*${name}`, 'i') }),
  );
  await waitFor(() => expect(quantity().value).not.toBe(''));
  return user;
}
async function expectLoadedMinimum(minQuantity: string, productId = product.id) {
  await waitFor(() => {
    expect(Number(quantity().value.replace(',', '.'))).toBe(Number(minQuantity));
    expect((dialog().getByRole('combobox', { name: /^Kho$/i }) as HTMLSelectElement).value).toBe(
      warehouse.id,
    );
    expect(
      (dialog().getByRole('combobox', { name: /^Sản phẩm$/i }) as HTMLSelectElement).value,
    ).toBe(productId);
    expect(dialog().getByRole('button', { name: /xóa mức tối thiểu/i })).toBeTruthy();
    expect(submit().getAttribute('aria-disabled')).not.toBe('true');
  });
}
function barrier() {
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { ready, release };
}
function SwitchIdentity() {
  const session = useAuthSession();
  return <button onClick={() => session.establish('minimum-next-identity')}>Đổi phiên</button>;
}
beforeEach(() => {
  polyfillDialog();
  navigation.path = '/kho/cai-dat';
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('minimum request bodies consume the R helper', () => {
  it.each([
    ['0', '0.000'],
    ['2,5', '2.500'],
    ['.125', '0.125'],
    ['0012.50', '12.500'],
  ])('normalizes %s without balance or document fields', (minQuantity, expected) => {
    expect(
      buildMinLevelsBody({
        warehouseId: warehouse.id.toUpperCase(),
        levels: [
          { key: 'local', productId: product.id.toUpperCase(), minQuantity, expectedVersion: 0 },
        ],
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        warehouseId: warehouse.id,
        levels: [{ productId: product.id, minQuantity: expected, expectedVersion: 0 }],
      },
    });
  });
  it('removes explicitly with null and the existing version', () => {
    expect(
      buildMinLevelsBody({
        warehouseId: warehouse.id,
        levels: [{ key: 'local', productId: product.id, minQuantity: null, expectedVersion: 4 }],
      }),
    ).toStrictEqual({
      ok: true,
      body: {
        warehouseId: warehouse.id,
        levels: [{ productId: product.id, minQuantity: null, expectedVersion: 4 }],
      },
    });
  });
  it.each([1, 200])('retains the R %s-line boundary without adding bulk UI', (count) => {
    const levels = Array.from({ length: count }, (_, index) => ({
      key: `row-${index}`,
      productId: `0190b2c0-0000-7000-8000-${(index + 1).toString(16).padStart(12, '0')}`,
      minQuantity: '0',
      expectedVersion: 0,
    }));
    const result = buildMinLevelsBody({ warehouseId: warehouse.id, levels });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error('Expected valid boundary');
    expect(result.body.levels).toHaveLength(count);
    expect(result.body.levels[0]).toEqual({
      productId: levels[0]!.productId,
      minQuantity: '0.000',
      expectedVersion: 0,
    });
  });
  it.each([0, 201])('rejects the R %s-line boundary', (count) => {
    const levels = Array.from({ length: count }, (_, index) => ({
      key: `row-${index}`,
      productId: `0190b2c0-0000-7000-8000-${(index + 1).toString(16).padStart(12, '0')}`,
      minQuantity: '1',
      expectedVersion: 0,
    }));
    expect(buildMinLevelsBody({ warehouseId: warehouse.id, levels })).toMatchObject({
      ok: false,
      errors: { levels: count ? 'tooManyLevels' : 'noLevels' },
    });
  });
  it.each(['', ' ', '-1', '1.2345', '1e3', '1.000', '10.500', '10.000', '20.500'])(
    'rejects invalid or ambiguous decimal %j',
    (minQuantity) => {
      expect(
        buildMinLevelsBody({
          warehouseId: warehouse.id,
          levels: [{ key: 'x', productId: product.id, minQuantity, expectedVersion: 0 }],
        }),
      ).toEqual({ ok: false, errors: { 'x.minQuantity': 'quantity' } });
    },
  );
  it.each([-1, 0.5, NaN])('rejects version %s', (expectedVersion) => {
    expect(
      buildMinLevelsBody({
        warehouseId: warehouse.id,
        levels: [{ key: 'x', productId: product.id, minQuantity: '0', expectedVersion }],
      }),
    ).toEqual({ ok: false, errors: { 'x.expectedVersion': 'version' } });
  });
  it('rejects case-insensitive duplicate products and unversioned removal', () => {
    expect(
      buildMinLevelsBody({
        warehouseId: warehouse.id,
        levels: [
          { key: 'a', productId: product.id, minQuantity: '1', expectedVersion: 0 },
          { key: 'b', productId: product.id.toUpperCase(), minQuantity: null, expectedVersion: 0 },
        ],
      }),
    ).toEqual({
      ok: false,
      errors: { 'b.productId': 'duplicateProduct', 'b.expectedVersion': 'version' },
    });
  });
});

describe('minimum configuration in real settings and stock pages', () => {
  it.each([
    ['settings', SettingsPage, '/kho/cai-dat'],
    ['stock', StockPage, '/kho/ton'],
  ] as const)(
    'opens the shared editor from %s before the first receipt',
    async (_name, Page, path) => {
      navigation.path = path;
      const calls = setup();
      renderScreen(<Page />);
      await openCreate();
      expect(quantity().value).toBe('');
      expect(dialog().getByRole('combobox', { name: /^Kho$/i })).toBeTruthy();
      expect(dialog().getByRole('combobox', { name: /^Sản phẩm$/i })).toBeTruthy();
      expect(writes(calls)).toEqual([]);
    },
  );

  const seededMinimumPages: [string, ComponentType, string][] = [
    ['settings list', SettingsPage, '/kho/cai-dat'],
    ['stock row', StockPage, '/kho/ton'],
  ];
  describe.each(seededMinimumPages)('%s seeded minimum editor', (_name, Page, path) => {
    it.each(canonicalMinimumCases)('saves $name with the seeded version', async (testCase) => {
      const { minQuantity, input, expected } = testCase;
      const expectedVersion = 7;
      let stored = { ...level, minQuantity, version: expectedVersion };
      const calls = setup({
        levels: () => json({ items: [stored], nextCursor: null } satisfies MinPage),
        write: () => {
          stored = { ...stored, minQuantity: expected, version: expectedVersion + 1 };
          return json({ items: [stored], removedProductIds: [] } satisfies MinResult);
        },
      });
      navigation.path = path;
      renderScreen(<Page />);
      const user = userEvent.setup();
      const controls =
        path === '/kho/ton'
          ? within(await screen.findByRole('table', { name: /danh sách tồn kho/i }))
          : screen;
      await user.click(
        await controls.findByRole('button', {
          name: new RegExp(`Sửa mức tối thiểu.*${product.name}`, 'i'),
        }),
      );
      await expectLoadedMinimum(minQuantity);
      expect(writes(calls)).toEqual([]);
      if (input !== null) fireEvent.change(quantity(), { target: { value: input } });
      await user.click(submit());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      expect(writes(calls)[0]).toEqual({
        method: 'PUT',
        path: '/inventory/min-levels',
        search: '',
        body: {
          warehouseId: warehouse.id,
          levels: [{ productId: product.id, minQuantity: expected, expectedVersion }],
        } satisfies MinBody,
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    });
  });

  it.each(canonicalMinimumCases)(
    'saves $name with the fetched version after switching products',
    async ({ minQuantity, input, expected }) => {
      const expectedVersion = 6;
      const selectedLevel = {
        ...level,
        productId: retail.id,
        productCode: retail.code,
        productName: retail.name,
        minQuantity,
        version: expectedVersion,
      };
      let stored = [{ ...level, minQuantity: '2.750', version: 2 }, selectedLevel];
      const calls = setup({
        levels: () => json({ items: stored, nextCursor: null } satisfies MinPage),
        write: () => {
          const updated = {
            ...selectedLevel,
            minQuantity: expected,
            version: expectedVersion + 1,
          };
          stored = [stored[0]!, updated];
          return json({ items: [updated], removedProductIds: [] } satisfies MinResult);
        },
      });
      await renderPanel();
      const user = await openCreate();
      await expectLoadedMinimum('2.750');
      await user.selectOptions(dialog().getByRole('combobox', { name: /^Sản phẩm$/i }), retail.id);
      await expectLoadedMinimum(minQuantity, retail.id);
      expect(writes(calls)).toEqual([]);
      if (input !== null) fireEvent.change(quantity(), { target: { value: input } });
      await user.click(submit());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      expect(writes(calls)[0]).toEqual({
        method: 'PUT',
        path: '/inventory/min-levels',
        search: '',
        body: {
          warehouseId: warehouse.id,
          levels: [{ productId: retail.id, minQuantity: expected, expectedVersion }],
        } satisfies MinBody,
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it.each(canonicalMinimumCases)(
    'saves $name with the current version after explicitly reloading a conflict',
    async ({ minQuantity, input, expected }) => {
      const expectedVersion = 9;
      let stored = { ...level, minQuantity: '4.250' };
      let conflict = true;
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const calls = setup({
        levels: () => json({ items: [stored], nextCursor: null } satisfies MinPage),
        write: () => {
          if (conflict) return problem(409, 'VERSION_CONFLICT');
          stored = { ...stored, minQuantity: expected, version: expectedVersion + 1 };
          return json({ items: [stored], removedProductIds: [] } satisfies MinResult);
        },
      });
      await renderPanel(owner, client);
      const user = await openExisting();
      await expectLoadedMinimum('4.250');
      fireEvent.change(quantity(), { target: { value: '12,5' } });
      await user.click(submit());
      expect((await dialog().findByRole('alert')).textContent).toContain(
        'Dữ liệu vừa thay đổi ở nơi khác.',
      );
      expect(writes(calls)).toHaveLength(1);
      expect(writes(calls)[0]!.body).toEqual({
        warehouseId: warehouse.id,
        levels: [{ productId: product.id, minQuantity: '12.500', expectedVersion: 4 }],
      });
      stored = { ...level, minQuantity, version: expectedVersion };
      await act(async () => {
        await client.invalidateQueries({ queryKey: ['inventory'] });
      });
      await screen.findByText(
        minQuantity === '10.500' ? /^10[,.]50{0,2}\s*ml$/ : /^10(?:[,.]0{1,3})?\s*ml$/,
      );
      expect(quantity().value).toBe('12,5');
      expect(writes(calls)).toHaveLength(1);
      await user.click(dialog().getByRole('button', { name: /tải lại/i }));
      await expectLoadedMinimum(minQuantity);
      conflict = false;
      if (input !== null) fireEvent.change(quantity(), { target: { value: input } });
      await user.click(submit());
      await waitFor(() => expect(writes(calls)).toHaveLength(2));
      expect(writes(calls)[1]).toEqual({
        method: 'PUT',
        path: '/inventory/min-levels',
        search: '',
        body: {
          warehouseId: warehouse.id,
          levels: [{ productId: product.id, minQuantity: expected, expectedVersion }],
        } satisfies MinBody,
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    },
  );

  it.each([
    ['new', false, 0],
    ['existing', true, 4],
  ] as const)(
    'saves a %s zero with its exact expectedVersion',
    async (_name, existing, expectedVersion) => {
      let stored: MinPage['items'] = existing ? [level] : [];
      const calls = setup({
        levels: () => json({ items: stored, nextCursor: null } satisfies MinPage),
        write: () => {
          stored = [{ ...level, minQuantity: '0.000', version: expectedVersion + 1 }];
          return json({ items: stored, removedProductIds: [] } satisfies MinResult);
        },
      });
      await renderPanel();
      const user = existing ? await openExisting() : await openCreate();
      fireEvent.change(quantity(), { target: { value: '0' } });
      await user.click(submit());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      expect(writes(calls)[0]).toEqual({
        method: 'PUT',
        path: '/inventory/min-levels',
        search: '',
        body: {
          warehouseId: warehouse.id,
          levels: [{ productId: product.id, minQuantity: '0.000', expectedVersion }],
        } satisfies MinBody,
      });
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(await screen.findByText(/0(?:[,.]000)?\s*ml/)).toBeTruthy();
    },
  );

  it('rejects blank as a field error and removes only through an explicit action', async () => {
    let stored = [level];
    const calls = setup({
      levels: () => json({ items: stored, nextCursor: null } satisfies MinPage),
      write: () => {
        stored = [];
        return json({ items: [], removedProductIds: [product.id] } satisfies MinResult);
      },
    });
    await renderPanel();
    const user = await openExisting();
    fireEvent.change(quantity(), { target: { value: '' } });
    await user.click(submit());
    expect((await dialog().findByRole('alert')).textContent).toMatch(/(?:nhập|hợp lệ|số lượng)/i);
    expect(quantity().getAttribute('aria-invalid')).toBe('true');
    expect(writes(calls)).toEqual([]);
    await user.click(dialog().getByRole('button', { name: /xóa mức tối thiểu/i }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({
      warehouseId: warehouse.id,
      levels: [{ productId: product.id, minQuantity: null, expectedVersion: 4 }],
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(
      screen.queryByRole('button', { name: new RegExp(`Sửa mức tối thiểu.*${product.name}`, 'i') }),
    ).toBeNull();
  });

  it('loads active retail and consumable choices from page two and preserves exact minimum pagination filters', async () => {
    const calls = setup({
      products: (call) =>
        json(
          new URLSearchParams(call.search).has('cursor')
            ? { items: [retail], nextCursor: null }
            : { items: [product], nextCursor: 'p2' },
        ),
      levels: (call) =>
        json(
          new URLSearchParams(call.search).has('cursor')
            ? { items: [level], nextCursor: null }
            : ({ items: [], nextCursor: 'm2' } satisfies MinPage),
        ),
    });
    await renderPanel();
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Cấu hình mức tối thiểu' }));
    await user.selectOptions(dialog().getByRole('combobox', { name: /^Kho$/i }), warehouse.id);
    const more = dialog().queryByRole('button', { name: /(?:thêm sản phẩm|xem thêm)/i });
    if (more) await user.click(more);
    expect(await dialog().findByRole('option', { name: new RegExp(retail.code) })).toBeTruthy();
    expect(dialog().getByRole('option', { name: new RegExp(product.code) })).toBeTruthy();
    const productCalls = calls.filter((call) => call.path === '/inventory/products');
    expect(
      productCalls.some((call) => new URLSearchParams(call.search).get('cursor') === 'p2'),
    ).toBe(true);
    expect(
      productCalls.every((call) => new URLSearchParams(call.search).get('status') === 'active'),
    ).toBe(true);
    expect(productCalls.every((call) => !new URLSearchParams(call.search).has('kind'))).toBe(true);
    await waitFor(() =>
      expect(
        reads(calls).some((call) => new URLSearchParams(call.search).get('cursor') === 'm2'),
      ).toBe(true),
    );
    expect(
      reads(calls)
        .filter((call) => new URLSearchParams(call.search).get('warehouseId') === warehouse.id)
        .every((call) => new URLSearchParams(call.search).get('limit') === '50'),
    ).toBe(true);
    expect(dialog().queryByRole('option', { name: /Kho cũ/ })).toBeNull();
    expect(writes(calls)).toEqual([]);
  });

  const deniedMinimumCases: [string, Me, string][] = [
    ['reader', reader, warehouse.id],
    [
      'other branch',
      {
        ...owner,
        isOwner: false,
        permissions: { 'inventory.view': ALL, 'inventory.manage': BRANCH },
      },
      otherWarehouse.id,
    ],
    [
      'central for branch manager',
      {
        ...owner,
        isOwner: false,
        permissions: { 'inventory.view': ALL, 'inventory.manage': BRANCH },
      },
      central.id,
    ],
  ];
  it.each(deniedMinimumCases)('prevents writes for %s', async (_name, me, warehouseId) => {
    const calls = setup({ me: () => me });
    await renderPanel(me);
    await waitFor(() =>
      expect(calls.some((call) => call.path === '/inventory/min-levels')).toBe(true),
    );
    if (me === reader)
      expect(screen.queryByRole('button', { name: 'Cấu hình mức tối thiểu' })).toBeNull();
    else {
      await userEvent.click(screen.getByRole('button', { name: 'Cấu hình mức tối thiểu' }));
      expect(
        [...(dialog().getByRole('combobox', { name: /^Kho$/i }) as HTMLSelectElement).options].some(
          (option) => option.value === warehouseId && !option.disabled,
        ),
      ).toBe(false);
    }
    expect(writes(calls)).toEqual([]);
  });

  it('allows covered branch minimum configuration while tenant settings are read-only', async () => {
    const me: Me = {
      ...owner,
      isOwner: false,
      permissions: { 'inventory.view': BRANCH, 'inventory.manage': BRANCH },
    };
    const calls = setup({
      me: () => me,
      write: () =>
        json({ items: [{ ...level, version: 1 }], removedProductIds: [] } satisfies MinResult),
    });
    renderScreen(<SettingsPage />);
    const user = await openCreate();
    fireEvent.change(quantity(), { target: { value: '10' } });
    await user.click(submit());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.path).toBe('/inventory/min-levels');
    expect(screen.queryByRole('button', { name: /^Lưu (?:cấu hình|cài đặt)$/i })).toBeNull();
  });

  it('does not offer archived products for setting but supports versioned removal of an archived minimum', async () => {
    const oldLevel = {
      ...level,
      productId: archivedProduct.id,
      productName: archivedProduct.name,
      productCode: archivedProduct.code,
    };
    const calls = setup({
      levels: () => json({ items: [oldLevel], nextCursor: null } satisfies MinPage),
      products: () => json({ items: [product, retail], nextCursor: null }),
      write: () => json({ items: [], removedProductIds: [archivedProduct.id] } satisfies MinResult),
    });
    await renderPanel();
    const user = await openExisting(archivedProduct.name);
    expect(quantity().disabled || quantity().readOnly).toBe(true);
    await user.click(dialog().getByRole('button', { name: /xóa mức tối thiểu/i }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({
      warehouseId: warehouse.id,
      levels: [{ productId: archivedProduct.id, minQuantity: null, expectedVersion: 4 }],
    });
  });

  it('preserves quantity, warehouse, product and version on 409 until explicit reload', async () => {
    let stored = level;
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
    });
    const calls = setup({
      levels: () => json({ items: [stored], nextCursor: null } satisfies MinPage),
      write: () => problem(409, 'VERSION_CONFLICT'),
    });
    await renderPanel(owner, client);
    const user = await openExisting();
    fireEvent.change(quantity(), { target: { value: '12,5' } });
    await user.click(submit());
    expect((await dialog().findByRole('alert')).textContent).toContain(
      'Dữ liệu vừa thay đổi ở nơi khác.',
    );
    stored = { ...level, minQuantity: '18.000', version: 8 };
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    expect(quantity().value).toBe('12,5');
    expect((dialog().getByRole('combobox', { name: /^Kho$/i }) as HTMLSelectElement).value).toBe(
      warehouse.id,
    );
    expect(
      (dialog().getByRole('combobox', { name: /^Sản phẩm$/i }) as HTMLSelectElement).value,
    ).toBe(product.id);
    await user.click(submit());
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]!.body).toEqual({
      warehouseId: warehouse.id,
      levels: [{ productId: product.id, minQuantity: '12.500', expectedVersion: 4 }],
    });
    await user.click(dialog().getByRole('button', { name: /tải lại/i }));
    await waitFor(() => expect(Number(quantity().value.replace(',', '.'))).toBe(18));
    fireEvent.change(quantity(), { target: { value: '19' } });
    await user.click(submit());
    await waitFor(() => expect(writes(calls)).toHaveLength(3));
    expect(writes(calls)[2]!.body).toEqual({
      warehouseId: warehouse.id,
      levels: [{ productId: product.id, minQuantity: '19.000', expectedVersion: 8 }],
    });
  });

  it('locks duplicate submissions, keeps errors and never retries or writes ledger resources', async () => {
    const pending = barrier();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false }, mutations: { retry: 3, retryDelay: 0 } },
    });
    const calls = setup({
      write: async () => {
        await pending.ready;
        return problem(503, 'SERVICE_UNAVAILABLE');
      },
    });
    await renderPanel(owner, client);
    await openCreate();
    fireEvent.change(quantity(), { target: { value: '0' } });
    const button = submit();
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(quantity().disabled || quantity().readOnly).toBe(true);
    expect(
      (button as HTMLButtonElement).disabled || button.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
    await act(async () => pending.release());
    await dialog().findByRole('alert');
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory'] });
    });
    expect(quantity().value).toBe('0');
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls).every((call) => call.path === '/inventory/min-levels')).toBe(true);
  });

  it.each(['Kho', 'Sản phẩm'] as const)(
    'requires explicit discard before changing %s with unsaved input',
    async (field) => {
      const calls = setup();
      await renderPanel();
      const user = await openCreate();
      fireEvent.change(quantity(), { target: { value: '12,5' } });
      const select = dialog().getByRole('combobox', { name: field }) as HTMLSelectElement;
      await user.selectOptions(select, field === 'Kho' ? otherWarehouse.id : retail.id);
      expect(quantity().value).toBe('12,5');
      expect(select.value).toBe(field === 'Kho' ? warehouse.id : product.id);
      await user.click(screen.getByRole('button', { name: /bỏ nội dung.*(?:đã chọn|chuyển)/i }));
      expect((dialog().getByRole('combobox', { name: field }) as HTMLSelectElement).value).toBe(
        field === 'Kho' ? otherWarehouse.id : retail.id,
      );
      expect(quantity().value).toBe('');
      expect(writes(calls)).toEqual([]);
    },
  );

  it('rechecks current Me before submitting an already open minimum editor', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let me = owner;
    const calls = setup({ me: () => me });
    renderScreen(<SettingsPage />, client);
    await openCreate();
    fireEvent.change(quantity(), { target: { value: '10' } });
    const button = submit();
    me = reader;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    fireEvent.click(button);
    expect(writes(calls)).toEqual([]);
    expect(client.getQueryData<Me>(ME_QUERY_KEY)?.permissions['inventory.manage']).toBeUndefined();
  });

  it.each([403, 404])(
    'handles current minimum %s with safe text and current-access refresh',
    async (status) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const calls = setup({
        write: () => problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'),
      });
      renderScreen(<SettingsPage />, client);
      const user = await openCreate();
      fireEvent.change(quantity(), { target: { value: '10' } });
      const meBefore = calls.filter((call) => call.path === '/me').length;
      const gateBefore = calls.filter(
        (call) =>
          call.path === '/inventory/warehouses' &&
          new URLSearchParams(call.search).get('limit') === '1',
      ).length;
      await user.click(submit());
      expect((await dialog().findByRole('alert')).textContent).toContain(
        status === 403 ? 'Bạn không có quyền thực hiện thao tác này.' : 'Không tìm thấy dữ liệu.',
      );
      if (status === 403) {
        await waitFor(() =>
          expect(calls.filter((call) => call.path === '/me').length).toBeGreaterThan(meBefore),
        );
        expect(
          calls.filter(
            (call) =>
              call.path === '/inventory/warehouses' &&
              new URLSearchParams(call.search).get('limit') === '1',
          ).length,
        ).toBeGreaterThan(gateBefore);
      }
      expect(writes(calls)).toHaveLength(1);
    },
  );

  it.each(['success', 'error', '403'] as const)(
    'clears the editor on identity change and ignores late %s',
    async (result) => {
      const pending = barrier();
      const calls = setup({
        write: async () => {
          await pending.ready;
          return result === 'success'
            ? json({
                items: [{ ...level, minQuantity: '81.000', version: 99 }],
                removedProductIds: [],
              } satisfies MinResult)
            : problem(
                result === '403' ? 403 : 503,
                result === '403' ? 'PERMISSION_DENIED' : 'SERVICE_UNAVAILABLE',
              );
        },
      });
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderScreen(
        <>
          <SwitchIdentity />
          <SettingsPage />
        </>,
        client,
      );
      const user = await openCreate();
      fireEvent.change(quantity(), { target: { value: '12' } });
      await user.click(submit());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      fireEvent.click(screen.getByRole('button', { name: 'Đổi phiên', hidden: true }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      await screen.findByRole('button', { name: 'Cấu hình mức tối thiểu' });
      const meBefore = calls.filter((call) => call.path === '/me').length;
      await act(async () => pending.release());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(screen.queryByText(/Đã lưu mức tối thiểu/i)).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
      expect(JSON.stringify(client.getQueriesData({ queryKey: ['inventory'] }))).not.toContain(
        '81.000',
      );
      expect(calls.filter((call) => call.path === '/me')).toHaveLength(meBefore);
      expect(writes(calls)).toHaveLength(1);
    },
  );

  it('cancels the old warehouse minimum GET and ignores its late payload', async () => {
    const pending = barrier();
    const calls = setup({
      levels: async (call) => {
        if (new URLSearchParams(call.search).get('warehouseId') === warehouse.id) {
          await pending.ready;
          return json({ items: [level], nextCursor: null } satisfies MinPage);
        }
        return json({ items: [], nextCursor: null } satisfies MinPage);
      },
    });
    const fetch = globalThis.fetch;
    const requests: Request[] = [];
    vi.stubGlobal('fetch', (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      requests.push(request);
      return fetch(request);
    });
    await renderPanel();
    await openCreate();
    await waitFor(() =>
      expect(
        reads(calls).some(
          (call) => new URLSearchParams(call.search).get('warehouseId') === warehouse.id,
        ),
      ).toBe(true),
    );
    await userEvent.selectOptions(
      dialog().getByRole('combobox', { name: 'Kho' }),
      otherWarehouse.id,
    );
    await waitFor(() =>
      expect(
        requests
          .filter(
            (request) =>
              new URL(request.url).pathname === '/api/inventory/min-levels' &&
              new URL(request.url).searchParams.get('warehouseId') === warehouse.id,
          )
          .every((request) => request.signal.aborted),
      ).toBe(true),
    );
    await act(async () => pending.release());
    expect((dialog().getByRole('combobox', { name: 'Kho' }) as HTMLSelectElement).value).toBe(
      otherWarehouse.id,
    );
    expect(quantity().value).toBe('');
  });
});

describe('stock minimum projection remains the R contract', () => {
  it('omits timestamps, deduplicates lot keys and repeats minima without calculating per-lot alerts', () => {
    const balance = {
      ...level,
      lotCode: 'A',
      expiryDate: null,
      quantity: '1.000',
      updatedAt: '2026-12-01T00:00:00Z',
    };
    const rows = projectStockMinimumRows({
      balances: [balance, balance, { ...balance, lotCode: 'B', quantity: '9.000' }],
      levels: [level],
      lowStockAlerts: [],
      balancesComplete: true,
      levelsComplete: true,
      lowStockComplete: true,
      filters: {},
    });
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).not.toHaveProperty('updatedAt');
      expect(row).toMatchObject({
        minQuantity: '10.000',
        minimumVersion: 4,
        lowStock: false,
        synthetic: false,
      });
    }
  });
  it.each([
    [false, true, {}],
    [true, false, {}],
    [true, true, { lotCode: 'SPECIFIC' }],
    [true, true, { warehouseId: otherWarehouse.id }],
    [true, true, { productId: retail.id }],
  ] as const)(
    'withholds synthetic zero for incomplete or filtered data (%s/%s/%j)',
    (balancesComplete, levelsComplete, filters) => {
      expect(
        projectStockMinimumRows({
          balances: [],
          levels: [level],
          lowStockAlerts: [],
          balancesComplete,
          levelsComplete,
          lowStockComplete: false,
          filters,
        }),
      ).toEqual([]);
    },
  );
});
