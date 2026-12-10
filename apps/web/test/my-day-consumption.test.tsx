// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { MyDayPage } from '../components/my-day/my-day-page';
import { AppointmentCard } from '../components/my-day/appointment-card';
import type { MyDayAppointment } from '../lib/my-day/model';
import { json, mockApi, polyfillDialog, problem, renderScreen, uid } from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));

const USER = uid(1),
  BRANCH = uid(2),
  APPT = uid(10),
  PRODUCT = uid(31),
  WH = uid(20);
const none = { all: false, branchIds: [] as string[], assigned: false, own: false };
const assigned = { ...none, assigned: true };
const today = (status = 'in_progress') => ({
  date: '2026-11-15',
  offToday: 'no_shift',
  shifts: [],
  timeOff: [],
  appointments: [
    {
      id: APPT,
      branchId: BRANCH,
      status,
      version: 1,
      startsAt: '2026-11-15T02:00:00Z',
      endsAt: '2026-11-15T03:00:00Z',
      serviceName: 'Peel da',
      resourceId: null,
      resourceName: null,
      customer: { id: null, name: 'Khách mẫu' },
      contactPhoneE164: null,
      performerAckAt: null,
    },
  ],
});
let permissions: Record<string, typeof none>;
function script({ status = 'in_progress', denied = 0, enabled = true } = {}) {
  permissions = { 'inventory.consume': assigned };
  return mockApi(({ path, method }) => {
    if (path === '/me')
      return json({
        user: { id: USER, fullName: 'KTV Lan', email: null, phoneMasked: null },
        isOwner: false,
        memberships: [],
        branches: [{ id: BRANCH, name: 'Q1' }],
        permissions: { 'appointment.view': assigned, 'shift.view': assigned, ...permissions },
      });
    if (path === '/me/schedule') return json({ days: [], timeOff: [] });
    if (path === '/me/today') return json(today(status));
    if (path === '/inventory/appointments/availability')
      return enabled ? json({ enabled: true }) : problem(403, 'INVENTORY_DISABLED');
    if (path === `/inventory/appointments/${APPT}/deduction`)
      return denied
        ? problem(denied, 'NOT_FOUND')
        : enabled
          ? json({ appointmentId: APPT, status: 'none' })
          : problem(403, 'INVENTORY_DISABLED');
    if (path === `/inventory/appointments/${APPT}/consumption-options`)
      return denied
        ? problem(denied, 'NOT_FOUND')
        : json({
            appointmentId: APPT,
            branchId: BRANCH,
            serviceId: uid(40),
            status,
            restrictedToNorm: true,
            norm: [
              {
                productId: PRODUCT,
                productCode: 'SER',
                productName: 'Serum A',
                baseUnit: 'ml',
                productStatus: 'active',
                quantity: '2',
                units: ['ml'],
              },
            ],
            warehouses: [{ id: WH, name: 'Kho Q1', isDefault: true }],
            lots: [],
          });
    if (method === 'POST' && path === `/inventory/appointments/${APPT}/consumption`)
      return json({ id: uid(50) }, 201);
    return problem(404, 'NOT_FOUND');
  });
}
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('opens the real consumption dialog from its own schedule card and records without reader navigation', async () => {
  const calls = script();
  renderScreen(<MyDayPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Ghi vật tư đã dùng' }));
  const quantity = await screen.findByLabelText('Số lượng (ml)');
  fireEvent.change(quantity, { target: { value: '1.25' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Lô' }), { target: { value: '__none__' } });
  fireEvent.click(screen.getByRole('button', { name: 'Ghi xuất vật tư' }));
  await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1));
  expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
    warehouseId: WH,
    lines: [{ productId: PRODUCT, enteredUnit: 'ml', enteredQuantity: '1.25' }],
  });
  expect(
    calls.every(
      (c) => !c.path.startsWith('/inventory/') || c.path.startsWith('/inventory/appointments/'),
    ),
  ).toBe(true);
  expect(document.querySelector('a[href^="/kho"]')).toBeNull();
  expect(calls.some((c) => c.path.startsWith('/appointments/'))).toBe(false);
});

it.each(['confirmed', 'cancelled', 'no_show'])(
  'does not offer consumption before/after service: %s',
  async (status) => {
    const calls = script({ status });
    renderScreen(<MyDayPage />);
    await screen.findByText('Peel da');
    expect(screen.queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/inventory/'))).toBe(false);
  },
);

it.each([{ enabled: false }, { denied: 404 }])(
  'hides disabled-plan or foreign-tenant reads: %j',
  async (options) => {
    script(options);
    renderScreen(<MyDayPage />);
    await screen.findByText('Peel da');
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    if (!options.enabled && options.enabled !== undefined)
      expect(screen.queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
    expect(screen.queryByText('Chưa trừ kho')).toBeNull();
  },
);

it('closes the real dialog and removes cached status after current grants are revoked', async () => {
  script();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderScreen(<MyDayPage />, client);
  fireEvent.click(await screen.findByRole('button', { name: 'Ghi vật tư đã dùng' }));
  await screen.findByLabelText('Số lượng (ml)');
  permissions = {};
  await act(() => client.invalidateQueries({ queryKey: ['me'] }));
  await waitFor(() =>
    expect(screen.queryByRole('dialog', { name: 'Vật tư dùng cho lịch hẹn' })).toBeNull(),
  );
  expect(screen.queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
  expect(screen.queryByText('Chưa trừ kho')).toBeNull();
});

it.each(['performer', 'branch'] as const)(
  'does not consume with unrelated %s provenance or scope',
  async (kind) => {
    const calls = script();
    if (kind === 'branch') permissions = { 'inventory.consume': { ...none, branchIds: [uid(99)] } };
    renderScreen(
      <AppointmentCard
        appointment={today().appointments[0] as MyDayAppointment}
        scheduleUserId={kind === 'performer' ? uid(99) : USER}
        focused={false}
        acking={false}
        onAck={() => undefined}
        onOpen={() => undefined}
      />,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(screen.queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/inventory/'))).toBe(false);
  },
);

it('mounts a single consumption control per appointment while the detail sheet is open', async () => {
  script();
  const appointment = today().appointments[0] as MyDayAppointment;
  function Harness() {
    const [detailOpen, setDetailOpen] = useState(false);
    return (
      <AppointmentCard
        appointment={appointment}
        scheduleUserId={USER}
        focused={false}
        detailOpen={detailOpen}
        acking={false}
        onAck={() => undefined}
        onOpen={() => setDetailOpen(true)}
      />
    );
  }
  renderScreen(<Harness />);
  expect(await screen.findByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Chi tiết' }));
  await waitFor(() =>
    expect(screen.queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull(),
  );
});

it('cannot submit or see materials when a foreign-tenant or uncovered appointment returns 404', async () => {
  const calls = script({ denied: 404 });
  renderScreen(<MyDayPage />);
  fireEvent.click(await screen.findByRole('button', { name: 'Ghi vật tư đã dùng' }));
  await screen.findByText('Bạn không còn quyền ghi vật tư cho lịch hẹn này.');
  expect(screen.queryByRole('button', { name: 'Ghi xuất vật tư' })).toBeNull();
  expect(screen.queryByText('Serum A')).toBeNull();
  expect(calls.some((c) => c.method === 'POST')).toBe(false);
});
