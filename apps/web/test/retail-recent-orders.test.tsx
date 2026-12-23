// @vitest-environment jsdom
// S25-05h; invariants 2, 7: the recent branch orders list against a scripted API. The API masks
// every phone; the list never shows one. No real service is reached.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RecentOrders } from '../components/retail/recent-orders';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  ownerMe,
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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BRANCH = uid(2);
const CUSTOMER = uid(141);
const STAFF = uid(77);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: readonly string[]) =>
  ({
    ...ownerMe,
    permissions: Object.fromEntries(permissions.map((name) => [name, ALL])),
  }) as unknown as Me;
const seller = meWith(['customer.order', 'customer.view']);
const manager = meWith(['customer.order', 'customer.view', 'user.manage']);
const noViewer = meWith(['customer.order']);

const order = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  branchId: BRANCH,
  branchName: 'Cơ sở Q1',
  customerId: CUSTOMER,
  customerName: 'Nguyễn Lan',
  createdBy: STAFF,
  createdByName: 'Thu Hà',
  status: 'active',
  cancelReason: null,
  createdAt: '2026-12-19T17:30:00.000Z',
  totalVnd: 550_000,
  version: 1,
  items: [
    {
      id: uid(n + 100),
      kind: 'product',
      productId: uid(121),
      productName: 'Kem dưỡng',
      quantity: 2,
      unitPriceVnd: 150_000,
      serviceId: null,
      serviceName: null,
      customerPackageId: null,
      packageTitle: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
    },
  ],
  ...over,
});

interface Routes {
  orders?: (call: Call) => Response;
  users?: () => Response;
}

function setup(me: Me, routes: Routes = {}) {
  const calls = mockApi((call) => {
    if (call.path === '/orders') {
      return routes.orders?.(call) ?? json({ items: [order(10)], nextCursor: null });
    }
    if (call.path === '/users') {
      return (
        routes.users?.() ?? json({ items: [{ id: STAFF, fullName: 'Thu Hà' }], nextCursor: null })
      );
    }
    return problem(500, 'UNEXPECTED');
  });
  renderScreen(<RecentOrders me={me} branchId={BRANCH} active />);
  return { calls };
}
const orderCalls = (calls: Call[]) => calls.filter((c) => c.path === '/orders');
const params = (call: Call) => new URLSearchParams(call.search);

describe('RecentOrders', () => {
  it('asks for the branch orders only while the tab is active', async () => {
    const calls = mockApi(() => json({ items: [order(10)], nextCursor: null }));
    function Harness() {
      const [active, setActive] = useState(false);
      return (
        <>
          <button type="button" onClick={() => setActive(true)}>
            show
          </button>
          <RecentOrders me={seller} branchId={BRANCH} active={active} />
        </>
      );
    }
    renderScreen(<Harness />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(orderCalls(calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'show' }));
    await screen.findByText('Nguyễn Lan');
    const [call] = orderCalls(calls);
    expect(params(call!).get('branchId')).toBe(BRANCH);
    expect(params(call!).get('limit')).toBe('30');
    expect(params(call!).has('from')).toBe(false);
    expect(params(call!).has('createdBy')).toBe(false);
  });

  it('shows a specific notice and fetches nothing without customer.view', async () => {
    const { calls } = setup(noViewer);
    expect(await screen.findByText('Bạn không có quyền xem danh sách đơn.')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(orderCalls(calls)).toHaveLength(0);
    expect(calls.some((c) => c.path === '/users')).toBe(false);
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(screen.queryByText('Chưa tải được danh sách đơn.')).toBeNull();
  });

  it('shows order number, masked customer link, time, employee, summary and total', async () => {
    setup(seller);
    const link = await screen.findByRole('link', { name: 'Nguyễn Lan' });
    expect(link.getAttribute('href')).toBe(`/khach-hang/${CUSTOMER}`);
    const row = link.closest('li')!;
    expect(within(row).getByText(`#${uid(10).slice(-4)}`)).toBeTruthy();
    expect(within(row).getByText('20/12 00:30')).toBeTruthy();
    expect(within(row).getByText('Thu Hà')).toBeTruthy();
    expect(within(row).getByText(/Kem dưỡng/)).toBeTruthy();
    expect(row.textContent).toMatch(/550\.000/);
    expect(within(row).queryByText('Đã hủy')).toBeNull();
  });

  it('marks cancelled orders and falls back for unknown names', async () => {
    setup(seller, {
      orders: () =>
        json({
          items: [order(11, { status: 'cancelled', customerName: null, createdByName: null })],
          nextCursor: null,
        }),
    });
    await screen.findByText('Đã hủy');
    expect(screen.getByRole('link', { name: 'Khách chưa có tên' })).toBeTruthy();
    expect(screen.getByText('Nhân viên đã nghỉ')).toBeTruthy();
  });

  it('sends the date range and "mine" as createdBy = my user id', async () => {
    const { calls } = setup(seller);
    await screen.findByText('Nguyễn Lan');
    fireEvent.change(screen.getByLabelText('Từ ngày'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByLabelText('Đến ngày'), { target: { value: '2026-12-19' } });
    fireEvent.change(screen.getByLabelText('Nhân viên'), { target: { value: 'mine' } });
    await waitFor(() => {
      const last = orderCalls(calls).at(-1)!;
      expect(params(last).get('from')).toBe('2026-12-01');
      expect(params(last).get('to')).toBe('2026-12-19');
      expect(params(last).get('createdBy')).toBe(ownerMe.user.id);
    });
  });

  it('shows an alert and sends nothing when from is after to', async () => {
    const { calls } = setup(seller);
    await screen.findByText('Nguyễn Lan');
    const before = orderCalls(calls).length;
    fireEvent.change(screen.getByLabelText('Từ ngày'), { target: { value: '2026-12-20' } });
    await waitFor(() => expect(orderCalls(calls).length).toBeGreaterThan(before));
    const afterValid = orderCalls(calls).length;
    fireEvent.change(screen.getByLabelText('Đến ngày'), { target: { value: '2026-12-19' } });
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Ngày bắt đầu phải trước ngày kết thúc.',
    );
    expect(orderCalls(calls)).toHaveLength(afterValid);
  });

  it('clears the filters', async () => {
    setup(seller);
    await screen.findByText('Nguyễn Lan');
    expect(screen.queryByRole('button', { name: 'Xóa lọc' })).toBeNull();
    fireEvent.change(screen.getByLabelText('Từ ngày'), { target: { value: '2026-12-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Xóa lọc' }));
    expect((screen.getByLabelText('Từ ngày') as HTMLInputElement).value).toBe('');
  });

  it('lists active staff only for user.manage and filters by the chosen one', async () => {
    const { calls } = setup(manager);
    await screen.findByRole('option', { name: 'Thu Hà' });
    const users = calls.find((c) => c.path === '/users')!;
    expect(params(users).get('status')).toBe('active');
    expect(params(users).get('branchId')).toBe(BRANCH);
    fireEvent.change(screen.getByLabelText('Nhân viên'), { target: { value: STAFF } });
    await waitFor(() => expect(params(orderCalls(calls).at(-1)!).get('createdBy')).toBe(STAFF));
  });

  it('never asks for staff without user.manage', async () => {
    const { calls } = setup(seller);
    await screen.findByText('Nguyễn Lan');
    expect(calls.some((c) => c.path === '/users')).toBe(false);
    expect(screen.queryByRole('option', { name: 'Thu Hà' })).toBeNull();
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Tất cả nhân viên',
      'Chỉ đơn của tôi',
    ]);
  });

  it('hides the staff options when /users answers 403', async () => {
    const { calls } = setup(manager, { users: () => problem(403, 'FORBIDDEN') });
    await screen.findByText('Nguyễn Lan');
    await waitFor(() => expect(calls.some((c) => c.path === '/users')).toBe(true));
    expect(screen.getAllByRole('option').map((o) => o.textContent)).toEqual([
      'Tất cả nhân viên',
      'Chỉ đơn của tôi',
    ]);
  });

  it('loads the next page with the cursor', async () => {
    const { calls } = setup(seller, {
      orders: (call) =>
        params(call).get('cursor') === 'c1'
          ? json({ items: [order(12, { customerName: 'Trần Mai' })], nextCursor: null })
          : json({ items: [order(10)], nextCursor: 'c1' }),
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    await screen.findByText('Trần Mai');
    expect(params(orderCalls(calls).at(-1)!).get('cursor')).toBe('c1');
    expect(screen.queryByRole('button', { name: 'Xem thêm' })).toBeNull();
    expect(screen.getAllByRole('listitem')).toHaveLength(2);
  });

  it('shows the empty state', async () => {
    setup(seller, { orders: () => json({ items: [], nextCursor: null }) });
    expect(await screen.findByText('Chưa có đơn nào trong khoảng này.')).toBeTruthy();
  });

  it.each([500, 403])('shows an error with retry on %i', async (status) => {
    let failing = true;
    const { calls } = setup(seller, {
      orders: () =>
        failing ? problem(status, 'X') : json({ items: [order(10)], nextCursor: null }),
    });
    await screen.findByText('Chưa tải được danh sách đơn.');
    failing = false;
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Nguyễn Lan');
    expect(orderCalls(calls)).toHaveLength(2);
  });

  it('shows no phone number anywhere', async () => {
    setup(seller, {
      orders: () =>
        json({ items: [order(10, { customerName: '09xx xxx 123' })], nextCursor: null }),
    });
    await screen.findByRole('link', { name: '09xx xxx 123' });
    expect(document.body.textContent).not.toMatch(/\d{9,}/);
  });
});
