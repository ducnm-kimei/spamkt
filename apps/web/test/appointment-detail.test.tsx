// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { IntlProvider } from 'use-intl';
import { AppointmentSheet } from '../components/appointments/appointment-sheet';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import {
  appointmentActionLabel,
  appointmentActions,
  appointmentErrorKey,
} from '../lib/appointments/detail';
import { ApiError } from '../lib/api/client';
import { ToastProvider } from '../components/ui/toast';
import { polyfillDialog } from './helpers/api-harness';

vi.mock('../lib/appointments/detail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/appointments/detail')>()),
  useAppointment: () => ({
    data: {
      id: 'a',
      serviceName: 'Peel da',
      status: 'pending',
      startsAt: '2026-11-15T07:30:00Z',
      endsAt: '2026-11-15T08:15:00Z',
      blockedUntil: '2026-11-15T08:30:00Z',
      branchId: 'b',
      serviceId: 's',
      version: 2,
      allowedActions: ['confirm', 'propose', 'reject', 'edit'],
      customer: { id: null, name: null },
      contactPhoneE164: '09xx xxx 123',
      performerName: null,
      performerUserId: null,
      resourceId: null,
      customerNote: null,
      internalNote: null,
      history: [],
    },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(),
  }),
  useAppointmentMutation: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }) }));

beforeAll(polyfillDialog);
afterEach(cleanup);

describe('appointment sheet', () => {
  it('orders only allowed actions and maps decision errors', () => {
    expect(appointmentActions(['complete', 'confirm', 'reject', 'edit', 'check-in'])).toEqual([
      'reject',
      'confirm',
      'check-in',
      'complete',
    ]);
    expect(appointmentActionLabel('confirm')).toBe('confirm');
    expect(appointmentErrorKey(new ApiError(409, null, '', 'SLOT_TAKEN'))).toBe('slotTaken');
  });

  it('renders masked customer details and only allowed actions', () => {
    render(
      <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
        <ToastProvider>
          <AppointmentSheet id="a" onClose={vi.fn()} />
        </ToastProvider>
      </IntlProvider>,
    );
    const dialog = screen.getByRole('dialog', { name: 'Peel da' });
    expect(screen.getByText('Khách · 09xx xxx 123', { selector: 'dd' })).toBeTruthy();
    expect(dialog.querySelector('a[href^="/khach-hang/"]')).toBeNull();
    expect(screen.getByRole('button', { name: 'Duyệt' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đang làm' })).toBeNull();
    expect(screen.queryByText('Lịch sử')).toBeNull();
  });
});
