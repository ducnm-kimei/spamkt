// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { BookingConfirm, BookingNotice } from '../components/booking-confirm';
import { initialBooking, type BookingState } from '../lib/booking/state';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/dat-lich' }));

const NOW = Date.parse('2026-12-17T03:00:00Z');
const held: BookingState = {
  ...initialBooking,
  branchId: 'b',
  serviceId: 's',
  startsAt: '2026-12-18T03:00:00.000Z',
  hold: {
    startsAt: '2026-12-18T03:00:00.000Z',
    endsAt: '2026-12-18T04:00:00.000Z',
    expiresAt: new Date(NOW + 900_000).toISOString(),
  },
  key: 'k',
};

function renderConfirm(over: Partial<React.ComponentProps<typeof BookingConfirm>> = {}) {
  const props = {
    state: held,
    dispatch: vi.fn(),
    now: NOW,
    signedIn: true,
    holdPending: false,
    submitting: false,
    retrySeconds: 0,
    onSubmit: vi.fn(),
    onRetryHold: vi.fn(),
    ...over,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
    ),
  );
  render(
    <PortalQueryProvider>
      <BookingConfirm {...props} />
    </PortalQueryProvider>,
  );
  return props;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows the clock and enables submit while the hold lives', () => {
  const props = renderConfirm();
  expect(screen.getByRole('timer').textContent).toContain('15:00');
  const button = screen.getByRole('button', { name: 'Đặt lịch' }) as HTMLButtonElement;
  expect(button.disabled).toBe(false);
  fireEvent.click(button);
  expect(props.onSubmit).toHaveBeenCalledOnce();
});

it('a guest gets the login link and no submit button', () => {
  renderConfirm({ signedIn: false, state: { ...held, hold: null, key: null } });
  expect(screen.getByRole('link', { name: 'Đăng nhập để đặt' }).getAttribute('href')).toBe(
    '/dang-nhap?tiep-tuc=/dat-lich',
  );
  expect(screen.queryByRole('button', { name: 'Đặt lịch' })).toBeNull();
});

it('disables submit while sending and while the hold is missing', () => {
  renderConfirm({ submitting: true });
  expect((screen.getByRole('button', { name: 'Đang gửi…' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  cleanup();
  renderConfirm({ state: { ...held, hold: null, key: null }, holdPending: true });
  expect((screen.getByRole('button', { name: 'Đặt lịch' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
  expect(screen.getByText('Đang giữ chỗ…')).toBeTruthy();
});

it('rateLimited interpolates the seconds and disables retry until zero', () => {
  render(<BookingNotice kind="rateLimited" onRetry={vi.fn()} retrySeconds={4} />);
  expect(screen.getByRole('alert').textContent).toContain('4 giây');
  expect(screen.getByRole('alert').textContent).not.toContain('{seconds}');
  expect((screen.getByRole('button', { name: 'Thử lại' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it('tooManyPending links to the appointments without a retry', () => {
  render(<BookingNotice kind="tooManyPending" onRetry={vi.fn()} retrySeconds={0} />);
  expect(screen.getByRole('link', { name: 'Xem lịch hẹn' }).getAttribute('href')).toBe('/lich-hen');
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('the done card is a status with a link to the appointments', () => {
  renderConfirm({ state: { ...held, done: true, hold: null, key: null } });
  expect(screen.getByRole('status').textContent).toContain('Chờ spa xác nhận.');
  expect(screen.getByRole('link', { name: 'Xem lịch hẹn' }).getAttribute('href')).toBe('/lich-hen');
});

it('the note shows its length against 500', () => {
  renderConfirm({ state: { ...held, note: 'abc' } });
  expect(screen.getByText('3/500')).toBeTruthy();
  expect(screen.getByRole('textbox').getAttribute('aria-describedby')).toBe('khach-note-count');
});
