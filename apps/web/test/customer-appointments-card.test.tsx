// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import {
  CustomerAppointmentsCard,
  CreateAppointmentButton,
} from '../components/appointments/customer-appointments-card';
import { customerAppointmentsKey } from '../lib/appointments/customer';
import { APPOINTMENTS_KEY } from '../lib/appointments/queries';
import { ME_QUERY_KEY } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

const all = { all: true, branchIds: [], assigned: false, own: false };
const permissions = { 'customer.view': all, 'appointment.view': all, 'appointment.create': all };
const customer = { id: uid(70), name: 'Ngọc' };
const path = `/customers/${customer.id}/appointments`;
const appointment = (n: number) => ({
  id: uid(n),
  startsAt: `2026-11-15T${String(7 + n).padStart(2, '0')}:00:00Z`,
  endsAt: `2026-11-15T${String(8 + n).padStart(2, '0')}:00:00Z`,
  status: 'confirmed',
  serviceName: `Dịch vụ ${n}`,
  performerName: 'Lan',
  contactPhoneE164: '+84987654321',
  customerNote: 'PRIVATE_CUSTOMER_NOTE',
  internalNote: 'PRIVATE_INTERNAL_NOTE',
});
function setup(items: unknown[] = [], granted: Record<string, typeof all> = permissions) {
  return mockApi((call) => {
    if (call.path === '/me') return json({ ...ownerMe, permissions: granted });
    if (call.path === path) return json({ items, nextCursor: null });
    if (call.path.endsWith('/services')) return json({ items: [] });
    throw new Error(`Unexpected request: ${call.path}`);
  });
}
const show = (viewAllHref?: string, onCreate?: () => void, client?: QueryClient) =>
  renderScreen(
    <CustomerAppointmentsCard
      customerId={customer.id}
      viewAllHref={viewAllHref}
      onCreate={onCreate}
    />,
    client,
  );

beforeAll(polyfillDialog);
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-15T07:00:00Z'));
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it('shows the earliest three appointments in Vietnam time with safe fields and links', async () => {
  const calls = setup([4, 3, 2, 1].map(appointment));
  show(`/khach-hang/${customer.id}`);
  const rows = await screen.findAllByRole('listitem');
  expect(rows).toHaveLength(3);
  const first = rows[0]!;
  expect(first.textContent).toContain('15/11 15:00');
  expect(rows.map((row) => within(row).getByRole('link').getAttribute('href'))).toEqual(
    [1, 2, 3].map((n) => `/lich-hen?id=${uid(n)}`),
  );
  expect(first.textContent).toContain('Dịch vụ 1');
  expect(first.textContent).toContain('Đã xác nhận');
  expect(first.textContent).toContain('Lan');
  expect(screen.getByRole('heading', { name: 'Lịch hẹn sắp tới', level: 3 })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem tất cả' }).getAttribute('href')).toBe(
    `/khach-hang/${customer.id}`,
  );
  for (const secret of ['+84987654321', 'PRIVATE_CUSTOMER_NOTE', 'PRIVATE_INTERNAL_NOTE']) {
    expect(document.body.innerHTML).not.toContain(secret);
  }
  expect(new URLSearchParams(calls.find((call) => call.path === path)?.search).get('limit')).toBe(
    '50',
  );
});

it('shows the empty state without an optional view-all link', async () => {
  setup();
  show();
  expect(await screen.findByText('Chưa có lịch hẹn sắp tới.')).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Xem tất cả' })).toBeNull();
});

it('retries a failed request on demand', async () => {
  let attempts = 0;
  mockApi((call) =>
    call.path === '/me'
      ? json({ ...ownerMe, permissions })
      : ++attempts === 1
        ? problem(500, 'INTERNAL_ERROR')
        : json({ items: [], nextCursor: null }),
  );
  show();
  expect(await screen.findByText('Không tải được lịch hẹn.')).toBeTruthy();
  expect(attempts).toBe(1);
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Chưa có lịch hẹn sắp tới.');
  expect(attempts).toBe(2);
});

it.each([403, 404])('hides the entire card on %i', async (status) => {
  mockApi((call) =>
    call.path === '/me' ? json({ ...ownerMe, permissions }) : problem(status, 'NOT_FOUND'),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  show(undefined, undefined, client);
  await waitFor(() =>
    expect(client.getQueryState(customerAppointmentsKey(customer.id))?.status).toBe('error'),
  );
  await waitFor(() => expect(screen.queryByText('Lịch hẹn sắp tới')).toBeNull());
  expect(screen.queryByRole('alert')).toBeNull();
});

it.each(['appointment.view', 'customer.view'])(
  'does not fetch or render without %s',
  async (missing) => {
    const calls = setup(
      [],
      Object.fromEntries(Object.entries(permissions).filter(([key]) => key !== missing)),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    show(undefined, undefined, client);
    await waitFor(() => expect(client.getQueryState(ME_QUERY_KEY)?.status).toBe('success'));
    await act(async () => {});
    expect(calls.some((call) => call.path === path)).toBe(false);
    expect(screen.queryByRole('heading')).toBeNull();
  },
);

it('marks loading as busy', async () => {
  let resolve!: (response: Response) => void;
  mockApi((call) =>
    call.path === '/me'
      ? json({ ...ownerMe, permissions })
      : new Promise<Response>((done) => {
          resolve = done;
        }),
  );
  show();
  await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).toBeTruthy());
  await act(async () => resolve(json({ items: [], nextCursor: null })));
  await screen.findByText('Chưa có lịch hẹn sắp tới.');
});

it('refreshes through the appointments query prefix', async () => {
  const calls = setup();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderScreen(<CustomerAppointmentsCard customerId={customer.id} />, client);
  await screen.findByText('Chưa có lịch hẹn sắp tới.');
  await act(() => client.invalidateQueries({ queryKey: APPOINTMENTS_KEY }));
  await waitFor(() => expect(calls.filter((call) => call.path === path)).toHaveLength(2));
});

it.each(['appointment.create', 'customer.view'])('hides create without %s', async (missing) => {
  const calls = setup(
    [],
    Object.fromEntries(Object.entries(permissions).filter(([key]) => key !== missing)),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderScreen(<CreateAppointmentButton customer={customer} branchId={uid(2)} />, client);
  await waitFor(() => expect(client.getQueryState(ME_QUERY_KEY)?.status).toBe('success'));
  await act(async () => {});
  expect(screen.queryByRole('button', { name: 'Tạo lịch hẹn' })).toBeNull();
  expect(calls.some((call) => call.path === '/me')).toBe(true);
});

it('opens the real form with the customer, branch and Vietnam date prefilled', async () => {
  vi.setSystemTime(new Date('2026-11-15T18:00:00Z'));
  setup();
  renderScreen(<CreateAppointmentButton customer={customer} branchId={uid(2)} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Tạo lịch hẹn' }));
  const dialog = await screen.findByRole('dialog');
  expect(within(dialog).getByText('Ngọc')).toBeTruthy();
  expect(within(dialog).queryByRole('searchbox', { name: 'Tìm khách' })).toBeNull();
  expect(within(dialog).getByLabelText('Cơ sở')).toHaveProperty('value', uid(2));
  expect(within(dialog).getByLabelText('Ngày')).toHaveProperty('value', '2026-11-16');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
});
