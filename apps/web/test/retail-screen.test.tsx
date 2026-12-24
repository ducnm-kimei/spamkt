// @vitest-environment jsdom
// S25-05h; invariant 2: the "Bán lẻ" page gate and screen (branch, tabs, mounted panels) against a
// scripted API. No real service is reached.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/ban-le/page';
import { RetailScreen } from '../components/retail/retail-screen';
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

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

beforeAll(polyfillDialog);
beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const Q1 = uid(2);
const Q3 = uid(3);
const CUSTOMER = uid(141);
const S1 = uid(131);
const STAFF = uid(77);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: readonly string[], branches = ownerMe.branches) =>
  ({
    ...ownerMe,
    branches,
    permissions: Object.fromEntries(permissions.map((name) => [name, ALL])),
  }) as unknown as Me;
const PERMS = ['customer.view', 'customer.edit', 'customer.order'];
const TWO = meWith(PERMS);
const MANAGER = meWith([...PERMS, 'user.manage']);
const ONE = meWith(PERMS, [{ id: Q1, name: 'Cơ sở Q1' }]);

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

function setup(
  ui: ReactNode,
  routes: { me?: Me; order?: () => Response; recent?: (call: Call) => Response } = {},
) {
  return {
    calls: mockApi((call) => {
      if (call.path === '/me') return json(routes.me ?? TWO);
      if (call.method === 'POST' && call.path.endsWith('/orders')) {
        return routes.order?.() ?? problem(500, 'INTERNAL_ERROR');
      }
      if (call.path === '/orders') {
        return routes.recent?.(call) ?? json({ items: [], nextCursor: null });
      }
      if (call.path === '/users') {
        return json({ items: [{ id: STAFF, fullName: 'Thu Hà' }], nextCursor: null });
      }
      if (call.path === '/services') {
        return json({ items: [{ id: S1, name: 'Peel da', priceVnd: 300_000 }] });
      }
      if (call.path === '/customers') return json({ items: [customerItem], nextCursor: null });
      return problem(500, 'UNEXPECTED');
    }),
    view: renderScreen(ui),
  };
}
const orderGets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/orders');

async function pickCustomer() {
  const input = await screen.findByRole('combobox', { name: 'Tìm khách' });
  fireEvent.change(input, { target: { value: 'an' } });
  await screen.findByText(/Nguyễn Lan/);
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(screen.queryByRole('combobox', { name: 'Tìm khách' })).toBeNull());
}

describe('/ban-le page gate', () => {
  it('shows the forbidden page without customer.order', async () => {
    setup(<Page />, { me: meWith(['customer.view']) });
    expect(await screen.findByText('403')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Bán lẻ' })).toBeNull();
  });

  it('shows the screen with customer.order', async () => {
    setup(<Page />);
    expect(await screen.findByRole('heading', { name: 'Bán lẻ' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Đơn gần đây' })).toBeTruthy();
  });
});

describe('RetailScreen', () => {
  it('shows the branch as text, not a select, for a single branch', async () => {
    setup(<RetailScreen me={ONE} />);
    expect(await screen.findByText('Cơ sở Q1')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Cơ sở' })).toBeNull();
  });

  it('warns when the user has no branch', () => {
    setup(<RetailScreen me={meWith(PERMS, [])} />);
    expect(screen.getByText('Bạn chưa được gán cơ sở nào để bán hàng.')).toBeTruthy();
    expect(screen.queryByRole('tablist')).toBeNull();
  });

  it('seeds the branch select from the stored branch, else the first', async () => {
    localStorage.setItem(`spamkt.branch.${TWO.user.id}`, Q3);
    setup(<RetailScreen me={TWO} />);
    const select = (await screen.findByRole('combobox', { name: 'Cơ sở' })) as HTMLSelectElement;
    expect(select.value).toBe(Q3);
    expect(screen.getByText('Đổi cơ sở sẽ làm mới giỏ hàng.')).toBeTruthy();
    cleanup();
    localStorage.clear();
    setup(<RetailScreen me={TWO} />);
    expect(
      ((await screen.findByRole('combobox', { name: 'Cơ sở' })) as HTMLSelectElement).value,
    ).toBe(Q1);
  });

  it('keeps the sale (customer) when switching tabs and loads orders only on the recent tab', async () => {
    const { calls } = setup(<RetailScreen me={ONE} />);
    await pickCustomer();
    expect(orderGets(calls)).toHaveLength(0);

    fireEvent.click(screen.getByRole('tab', { name: 'Đơn gần đây' }));
    await waitFor(() => expect(orderGets(calls)).toHaveLength(1));
    expect(new URLSearchParams(orderGets(calls)[0]!.search).get('branchId')).toBe(Q1);
    expect(screen.getByRole('tab', { name: 'Đơn gần đây' }).getAttribute('aria-selected')).toBe(
      'true',
    );

    fireEvent.click(screen.getByRole('tab', { name: 'Bán hàng' }));
    expect(screen.queryByRole('combobox', { name: 'Tìm khách' })).toBeNull();
    expect(screen.getAllByText(/Nguyễn Lan/).length).toBeGreaterThan(0);
  });

  it('opens the recent tab from the unknown-failure action', async () => {
    const { calls } = setup(<RetailScreen me={ONE} />);
    await pickCustomer();
    fireEvent.click(await screen.findByRole('option', { name: /Peel da/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Tạo đơn' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Xem đơn gần đây' }));
    expect(screen.getByRole('tab', { name: 'Đơn gần đây' }).getAttribute('aria-selected')).toBe(
      'true',
    );
    await waitFor(() => expect(orderGets(calls)).toHaveLength(1));
  });

  it('gives the tab panels accessible names', async () => {
    setup(<RetailScreen me={ONE} />);
    await screen.findByRole('combobox', { name: 'Tìm khách' });
    expect(screen.getByRole('tabpanel', { name: 'Bán hàng' })).toBeTruthy();
    fireEvent.click(screen.getByRole('tab', { name: 'Đơn gần đây' }));
    expect(await screen.findByRole('tabpanel', { name: 'Đơn gần đây' })).toBeTruthy();
  });

  it('drops the employee filter of one branch when the branch changes', async () => {
    const { calls } = setup(<RetailScreen me={MANAGER} />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Đơn gần đây' }));
    await waitFor(() => expect(orderGets(calls)).toHaveLength(1));
    await screen.findByRole('option', { name: 'Thu Hà' });
    const employee = screen.getByLabelText('Nhân viên') as HTMLSelectElement;
    fireEvent.change(employee, { target: { value: STAFF } });
    await waitFor(() =>
      expect(new URLSearchParams(orderGets(calls).at(-1)!.search).get('createdBy')).toBe(STAFF),
    );

    const before = orderGets(calls).length;
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở' }), { target: { value: Q3 } });
    await waitFor(() => expect(orderGets(calls).length).toBeGreaterThan(before));
    const next = orderGets(calls).slice(before);
    for (const call of next) {
      const params = new URLSearchParams(call.search);
      expect(params.get('branchId')).toBe(Q3);
      expect(params.has('createdBy')).toBe(false);
    }
    expect((screen.getByLabelText('Nhân viên') as HTMLSelectElement).value).toBe('');
    expect(screen.getByRole('option', { name: 'Tất cả nhân viên' })).toBeTruthy();
  });

  it('remounts the sale panel when the branch changes', async () => {
    setup(<RetailScreen me={TWO} />);
    await pickCustomer();
    fireEvent.change(await screen.findByRole('combobox', { name: 'Cơ sở' }), {
      target: { value: Q3 },
    });
    expect(await screen.findByRole('combobox', { name: 'Tìm khách' })).toBeTruthy();
    expect(screen.queryByText('Khách đang chọn')).toBeNull();
  });
});
