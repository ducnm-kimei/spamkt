// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextAppointmentsCard } from '../components/dashboard/next-appointments-card';
import { dayRange, todayInVietnam } from '../lib/appointments/model';
import { messages } from '../lib/i18n';
import { json, mockApi, problem, renderScreen } from './helpers/api-harness';

const appointment = (overrides: Record<string, unknown> = {}) => ({
  id: 'id-1',
  branchId: 'b1',
  serviceId: 's1',
  serviceName: 'Chăm sóc da',
  status: 'confirmed',
  version: 1,
  startsAt: '2026-11-03T02:00:00.000Z',
  endsAt: '2026-11-03T02:45:00.000Z',
  blockedUntil: '2026-11-03T03:00:00.000Z',
  customer: { id: null, name: 'Khách An' },
  contactName: null,
  contactPhoneE164: null,
  source: 'staff',
  customerNotNotified: false,
  customerNote: null,
  internalNote: null,
  performerName: null,
  performerUserId: null,
  resourceId: null,
  ...overrides,
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('NextAppointmentsCard', () => {
  it('loads today appointments and renders the allowed fields with a day link', async () => {
    const calls = mockApi(({ path }) =>
      path === '/appointments'
        ? json({ items: [appointment()], truncated: false })
        : problem(404, 'NOT_FOUND'),
    );
    renderScreen(<NextAppointmentsCard />);
    await screen.findByText('Khách An');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.path).toBe('/appointments');
    const range = dayRange(todayInVietnam());
    const params = new URLSearchParams(calls[0]?.search);
    expect(params.get('from')).toBe(range.from);
    expect(params.get('to')).toBe(range.to);
    expect(screen.getByText('09:00')).toBeTruthy();
    expect(screen.getByText('Chăm sóc da')).toBeTruthy();
    expect(screen.getByText('Chưa gán')).toBeTruthy();
    expect(screen.getByText('Đã xác nhận').className).toContain('bg-success-soft');
    const link = screen.getByRole('link', { name: /Khách An/ });
    expect(link.getAttribute('href')).toBe('/lich-hen?tab=ngay&date=2026-11-03&id=id-1');
    expect(
      screen.getByRole('link', { name: messages.dashboard.next.viewAll }).getAttribute('href'),
    ).toBe(`/lich-hen?tab=ngay&date=${todayInVietnam()}`);
  });

  it('never renders contact or note fields and shows a guest name without an id', async () => {
    mockApi(({ path }) =>
      path === '/appointments'
        ? json({
            items: [
              appointment({
                customer: { id: null, name: 'Khách' },
                contactName: 'Nguyễn Văn Bí Mật',
                contactPhoneE164: '+84901234567',
                customerNote: 'Ghi chú khách bí mật',
                internalNote: 'Ghi chú nội bộ bí mật',
              }),
            ],
            truncated: false,
          })
        : problem(404, 'NOT_FOUND'),
    );
    const { container } = renderScreen(<NextAppointmentsCard />);
    await screen.findByText('Khách');
    for (const secret of [
      'Nguyễn Văn Bí Mật',
      '+84901234567',
      'Ghi chú khách bí mật',
      'Ghi chú nội bộ bí mật',
    ]) {
      expect(container.textContent).not.toContain(secret);
    }
  });

  it('shows the empty text when today has no appointments', async () => {
    mockApi(() => json({ items: [], truncated: false }));
    renderScreen(<NextAppointmentsCard />);
    await screen.findByText(messages.dashboard.next.empty);
  });

  it('shows a status skeleton while loading', async () => {
    mockApi(() => new Promise<Response>(() => undefined));
    const { container } = renderScreen(<NextAppointmentsCard />);
    const status = await screen.findByRole('status');
    expect(status.querySelectorAll('[aria-hidden="true"]')).toHaveLength(3);
    expect(container.textContent).toContain(messages.shell.loading);
  });

  it('shows the error and refetches on Thử lại after a 500', async () => {
    let fail = true;
    const calls = mockApi(({ path }) =>
      path !== '/appointments'
        ? problem(404, 'NOT_FOUND')
        : fail
          ? problem(500, 'internal')
          : json({ items: [appointment()], truncated: false }),
    );
    renderScreen(<NextAppointmentsCard />);
    await screen.findByText(messages.dashboard.next.loadError);
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: messages.dashboard.retry }));
    await screen.findByText('Khách An');
    expect(calls.filter((call) => call.path === '/appointments')).toHaveLength(2);
  });

  it.each([403, 404])('renders nothing for a %s response', async (status) => {
    const calls = mockApi(() => problem(status, status === 403 ? 'FORBIDDEN' : 'NOT_FOUND'));
    const { container } = renderScreen(<NextAppointmentsCard />);
    await waitFor(() => expect(calls).toHaveLength(1));
    await waitFor(() =>
      expect(screen.queryByRole('region', { name: messages.dashboard.next.title })).toBeNull(),
    );
    expect(container.textContent).toBe('');
  });

  it('refetches /appointments after the appointments queries are invalidated', async () => {
    const calls = mockApi(({ path }) =>
      path === '/appointments'
        ? json({ items: [appointment()], truncated: false })
        : problem(404, 'NOT_FOUND'),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<NextAppointmentsCard />, client);
    await screen.findByText('Khách An');
    expect(calls).toHaveLength(1);
    await client.invalidateQueries({ queryKey: ['appointments'] });
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.every((call) => call.path === '/appointments')).toBe(true);
  });
});
