// @vitest-environment jsdom
// S30-04b; invariant 2: "Dùng buổi đầu ngay" on the retail screen. The package sale and the walk-in
// are two separate writes, against a scripted API. No real service is reached.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SalePanel } from '../components/retail/sale-panel';
import type { Me } from '../lib/auth/use-me';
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

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const [BRANCH, OTHER] = [uid(101), uid(102)];
const PEEL = uid(131);
const CUSTOMER = uid(141);
const ITEM = uid(20);
const PACKAGE = uid(300);
const TEMPLATE = uid(151);
const WALK_IN = 'Khách đến, dùng dịch vụ';
const USE_NOW = 'Dùng buổi đầu ngay';
const PENDING = 'Đơn đã tạo, chưa ghi buổi dùng nào.';
const DONE = 'Đã ghi lịch dùng buổi đầu.';
const UNKNOWN = 'Chưa rõ buổi dùng đã ghi chưa. Kiểm tra Lịch hôm nay trước khi ghi lại.';

const all = { all: true, branchIds: [], assigned: false, own: false };
const at = (branchId: string) => ({ ...all, all: false, branchIds: [branchId] });
const base: Me['permissions'] = {
  'customer.view': all,
  'customer.edit': all,
  'customer.order': all,
  'customer.payment': all,
  'customer.package': all,
  'appointment.create': all,
  'appointment.approve': all,
};
const actor = (permissions: Me['permissions']) =>
  ({
    ...ownerMe,
    memberships: [],
    branches: [
      { id: BRANCH, name: 'Cơ sở Q1' },
      { id: OTHER, name: 'Cơ sở Q3' },
    ],
    permissions,
  }) as unknown as Me;

const customerItem = {
  id: CUSTOMER,
  name: 'Nguyễn Lan',
  phone: '09xx xxx 123',
  tags: [],
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-12-19T01:00:00.000Z',
  avatarUrl: null,
  saleAssignees: [],
};
const template = {
  id: TEMPLATE,
  name: 'Gói peel da',
  referencePriceVnd: 4_000_000,
  kind: 'sessions',
  validDays: null,
  items: [{ serviceId: PEEL, serviceName: 'Peel da', sessionsIncluded: 5 }],
};
const soldPackage = {
  id: PACKAGE,
  title: 'Gói peel da',
  kind: 'sessions',
  branchId: null,
  branchName: null,
  expiresOn: null,
  status: 'active',
  displayStatus: 'active',
  createdAt: '2026-12-24T01:00:00.000Z',
  usedSessions: 0,
  referencePriceVnd: null,
  internalNote: null,
  items: [
    {
      id: ITEM,
      serviceId: PEEL,
      serviceName: 'Peel da',
      sessionsIncluded: 5,
      used: 0,
      remaining: 5,
    },
  ],
};
const order = {
  id: uid(50),
  branchId: BRANCH,
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  createdAt: '2026-12-24T01:00:00.000Z',
  totalVnd: 4_000_000,
  items: [],
};
const [WAREHOUSE, PRODUCT] = [uid(170), uid(171)];
const warehouse = {
  id: WAREHOUSE,
  name: 'Kho Q1',
  branchId: BRANCH,
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const product = {
  id: PRODUCT,
  code: 'SP01',
  name: 'Kem dưỡng',
  imageUrl: null,
  hasImage: false,
  baseUnit: 'Chai',
  kind: 'retail',
  status: 'active',
  category: null,
  archivedAt: null,
  salePriceVnd: 150_000,
  units: [],
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
};
const balance = {
  warehouseId: WAREHOUSE,
  productId: PRODUCT,
  productCode: 'SP01',
  productName: 'Kem dưỡng',
  baseUnit: 'Chai',
  lotCode: 'L1',
  expiryDate: null,
  quantity: '5',
  updatedAt: '2026-01-01T00:00:00Z',
};
const voucher = {
  id: uid(180),
  name: 'Voucher 1 triệu',
  faceValueVnd: 1_000_000,
  salePriceVnd: 800_000,
  validDays: 90,
};

interface Routes {
  sale?: () => Response | Promise<Response>;
  walkIn?: () => Response;
}

function setup(me: Me = actor(base), routes: Routes = {}) {
  const calls = mockApi((c) => {
    if (c.method === 'POST' && c.path.endsWith('/package-sales'))
      return routes.sale?.() ?? json({ order, package: soldPackage, payment: null }, 201);
    if (c.method === 'POST' && c.path.endsWith('/walk-in'))
      return routes.walkIn?.() ?? json({ id: uid(90) }, 201);
    if (c.path === '/customer-package-templates') return json({ items: [template] });
    if (c.path === '/services')
      return json({ items: [{ id: PEEL, name: 'Peel da', priceVnd: 300_000 }] });
    if (c.path === '/customers') return json({ items: [customerItem], nextCursor: null });
    if (c.path === `/customers/${CUSTOMER}/packages`)
      return json({ items: [soldPackage], nextCursor: null });
    if (c.path === '/voucher-options') return json({ items: [voucher] });
    if (c.path === '/inventory/warehouses') return json({ items: [warehouse], nextCursor: null });
    if (c.path === '/inventory/products') return json({ items: [product], nextCursor: null });
    if (c.path === '/inventory/balances') return json({ items: [balance], nextCursor: null });
    if (c.path.endsWith('/services'))
      return json({
        items: [{ enabled: true, service: { id: PEEL, name: 'Peel da', resourceKind: null } }],
      });
    if (c.path === '/appointments/availability')
      return json({
        exactStartAllowed: false,
        overlapOverrideAllowed: false,
        reason: null,
        slots: [],
        performers: [],
        now: {
          startsAt: '2026-12-24T03:00:00.000Z',
          refusal: null,
          freeResourceIds: [],
          performers: [],
        },
      });
    return problem(500, 'UNEXPECTED');
  });
  // Stands in for the retail tabs: the sale panel stays mounted while another tab is shown.
  let showSaleTab!: (active: boolean) => void;
  function Tabs() {
    const [active, setActive] = useState(true);
    showSaleTab = (next) => act(() => setActive(next));
    return <SalePanel me={me} branchId={BRANCH} active={active} />;
  }
  renderScreen(<Tabs />);
  const posts = (suffix: string): Call[] =>
    calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix));
  return { calls, posts, showSaleTab: (active: boolean) => showSaleTab(active) };
}

const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const box = () => screen.queryByRole('checkbox', { name: USE_NOW }) as HTMLInputElement | null;
const walkInDialog = async () => within(await screen.findByRole('dialog', { name: WALK_IN }));

async function pickCustomer() {
  const input = await screen.findByRole('combobox', { name: 'Tìm khách' });
  fireEvent.change(input, { target: { value: 'an' } });
  await screen.findByText(/Nguyễn Lan/);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Tìm khách' })).toBeNull());
}
async function addPackage() {
  fireEvent.click(await screen.findByRole('tab', { name: 'Gói liệu trình' }));
  fireEvent.click(await screen.findByRole('option', { name: /Gói peel da/ }));
  await screen.findByLabelText('Giá Gói peel da');
}
async function sell(tick: boolean) {
  await pickCustomer();
  await addPackage();
  if (tick) await userEvent.click(box()!);
  fireEvent.click(button('Tạo đơn'));
}

describe('SalePanel first use', () => {
  it('sells once, opens the walk-in on the sold line and completes it', async () => {
    const { posts } = setup();
    await sell(true);
    const dialog = await walkInDialog();
    expect(screen.getByRole('heading', { name: 'Đã tạo đơn' })).toBeTruthy();
    expect(posts('/package-sales')).toHaveLength(1);
    expect(posts('/package-sales')[0]!.body).not.toHaveProperty('useNow');
    const radio = await dialog.findByRole<HTMLInputElement>('radio', { name: /Gói peel da/ });
    expect(radio.checked).toBe(true);
    const complete = dialog.getByRole<HTMLButtonElement>('button', { name: 'Hoàn thành luôn' });
    await waitFor(() => expect(complete.disabled).toBe(false));
    await userEvent.click(complete);
    expect(await screen.findByText(DONE)).toBeTruthy();
    expect(screen.queryByRole('button', { name: USE_NOW })).toBeNull();
    expect(posts('/walk-in')).toHaveLength(1);
    expect(posts('/walk-in')[0]!.body).toMatchObject({
      branchId: BRANCH,
      customerPackageItemId: ITEM,
    });
  });

  it('is off by default: only the receipt', async () => {
    const { posts } = setup();
    await pickCustomer();
    await addPackage();
    expect(box()!.checked).toBe(false);
    fireEvent.click(button('Tạo đơn'));
    await screen.findByRole('heading', { name: 'Đã tạo đơn' });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText(PENDING)).toBeNull();
    expect(posts('/package-sales')).toHaveLength(1);
  });

  it('keeps the order when the dialog is closed, and can reopen it', async () => {
    const { posts } = setup();
    await sell(true);
    const dialog = await walkInDialog();
    await userEvent.click(dialog.getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText(PENDING)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Đã tạo đơn' })).toBeTruthy();
    await userEvent.click(button(USE_NOW));
    await walkInDialog();
    expect(posts('/package-sales')).toHaveLength(1);
  });

  it('shows a refused walk-in in the dialog and keeps the receipt', async () => {
    const { posts } = setup(actor(base), { walkIn: () => problem(409, 'SLOT_TAKEN') });
    await sell(true);
    const dialog = await walkInDialog();
    const complete = dialog.getByRole<HTMLButtonElement>('button', { name: 'Hoàn thành luôn' });
    await waitFor(() => expect(complete.disabled).toBe(false));
    await userEvent.click(complete);
    expect(await dialog.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Đã tạo đơn', hidden: true })).toBeTruthy();
    expect(screen.queryByText(DONE)).toBeNull();
    expect(posts('/package-sales')).toHaveLength(1);
  });

  it('warns and offers no second walk-in after an unknown result', async () => {
    const { posts } = setup(actor(base), { walkIn: () => problem(500, 'INTERNAL_ERROR') });
    await sell(true);
    const dialog = await walkInDialog();
    const complete = dialog.getByRole<HTMLButtonElement>('button', { name: 'Hoàn thành luôn' });
    await waitFor(() => expect(complete.disabled).toBe(false));
    await userEvent.click(complete);
    await dialog.findByRole('button', { name: 'Gửi lại' });
    await userEvent.click(dialog.getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByText(UNKNOWN)).toBeTruthy();
    expect(screen.queryByText(PENDING)).toBeNull();
    expect(screen.queryByRole('button', { name: USE_NOW })).toBeNull();
    expect(posts('/walk-in')).toHaveLength(1);
  });

  it('waits for the sale tab before opening the walk-in', async () => {
    let answer!: (response: Response) => void;
    const sale = new Promise<Response>((resolve) => (answer = resolve));
    const { posts, showSaleTab } = setup(actor(base), {
      sale: () => sale,
    });
    await sell(true);
    await waitFor(() => expect(posts('/package-sales')).toHaveLength(1));
    showSaleTab(false);
    answer(json({ order, package: soldPackage, payment: null }, 201));
    await screen.findByText(PENDING);
    expect(screen.queryByRole('dialog')).toBeNull();
    showSaleTab(true);
    await walkInDialog();
  });

  it('opens nothing after an unknown sale failure', async () => {
    const { posts } = setup(actor(base), { sale: () => problem(500, 'INTERNAL_ERROR') });
    await sell(true);
    await screen.findByText(/Chưa rõ đơn đã được tạo chưa/);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts('/walk-in')).toHaveLength(0);
  });

  it.each([
    [
      'without appointment.approve',
      actor(Object.fromEntries(Object.entries(base).filter(([k]) => k !== 'appointment.approve'))),
    ],
    [
      'when approve covers another branch only',
      actor({ ...base, 'appointment.approve': at(OTHER) }),
    ],
  ])('has no box %s', async (_name, me) => {
    setup(me);
    await addPackage();
    expect(box()).toBeNull();
  });

  it('has no box for a single service', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Dịch vụ' }));
    fireEvent.click(await screen.findByRole('option', { name: /Peel da/ }));
    await screen.findByLabelText('Giá Peel da');
    expect(box()).toBeNull();
  });

  it('has no box for a voucher', async () => {
    setup();
    fireEvent.click(await screen.findByRole('tab', { name: 'Voucher' }));
    fireEvent.click(await screen.findByRole('option', { name: /Voucher 1 triệu/ }));
    await screen.findByRole('button', { name: 'Xóa Voucher 1 triệu' });
    expect(box()).toBeNull();
  });

  it('has no box for a product', async () => {
    setup(actor({ ...base, 'inventory.view': all }));
    const input = await screen.findByRole('combobox', { name: 'Sản phẩm' });
    await screen.findByRole('option', { name: /Kem dưỡng/ });
    fireEvent.keyDown(input, { key: 'Enter' });
    await screen.findByLabelText('Số lượng Kem dưỡng');
    expect(box()).toBeNull();
  });

  it('is off again after "Bán tiếp"', async () => {
    setup();
    await sell(true);
    const dialog = await walkInDialog();
    await userEvent.click(dialog.getByRole('button', { name: 'Hủy' }));
    await userEvent.click(button('Bán tiếp'));
    await screen.findByRole('combobox', { name: 'Tìm khách' });
    await addPackage();
    expect(box()!.checked).toBe(false);
  });
});
