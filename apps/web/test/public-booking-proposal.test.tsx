// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, expect, it, vi } from 'vitest';
import { PublicBookingPage } from '../components/public-booking/public-booking-page';
import type { operations } from '../lib/api/schema';
import { messages } from '../lib/i18n';
import { json, problem } from './helpers/api-harness';

const token = 'a'.repeat(43);
const path = `/api/public/booking/${token}`;
type View = operations['publicBookingView']['responses'][200]['content']['application/json'];
const proposal: Extract<View, { kind: 'proposal' }> = {
  kind: 'proposal',
  tenant: { name: 'Spa Mộc' },
  branch: { name: 'Cơ sở Q1', openingHoursToday: [] },
  service: { name: 'Chăm sóc da', durationMinutes: 30 },
  originalStartsAt: '2026-11-19T07:30:00Z',
  proposedStartsAt: '2026-11-19T18:00:00Z',
  confirmBefore: '2026-11-18T18:15:00Z',
};
// Distinct from the original proposal so success must render the server's response.
const confirmed = () => json({ status: 'confirmed', startsAt: '2026-11-19T18:15:00Z' });
const confirmButton = () =>
  screen.findByRole<HTMLButtonElement>('button', { name: 'Xác nhận giờ mới' });

function show(confirm: () => Response | Promise<Response> = confirmed) {
  const post = vi.fn(confirm);
  vi.stubGlobal('fetch', async (request: Request) => {
    const url = new URL(request.url);
    expect(url.origin).toBe(window.location.origin);
    expect(request.referrerPolicy).toBe('no-referrer');
    if (url.pathname === path && request.method === 'GET') return json(proposal);
    expect(url.pathname).toBe(`${path}/proposal/confirm`);
    expect(request.method).toBe('POST');
    expect(request.body).toBeNull();
    return post();
  });
  render(
    <IntlProvider locale="vi" messages={messages}>
      <QueryClientProvider client={new QueryClient()}>
        <PublicBookingPage token={token} />
      </QueryClientProvider>
    </IntlProvider>,
  );
  return post;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('shows the proposed change and deadline in Vietnam time without a decline action', async () => {
  const post = show();
  await screen.findByRole('heading', { level: 1, name: 'Spa đề xuất giờ mới' });
  expect(screen.getByText('Spa Mộc')).toBeTruthy();
  expect(screen.getByText('Chăm sóc da · Cơ sở Q1')).toBeTruthy();
  expect(screen.getByText('Giờ bạn chọn:')).toBeTruthy();
  expect(screen.getByText('19/11 14:30').closest('s')).toBeTruthy();
  expect(screen.getByText('đã thay đổi').classList.contains('sr-only')).toBe(true);
  expect(screen.getByText('Giờ đề xuất:')).toBeTruthy();
  expect(screen.getByText('20/11 01:00').closest('strong')).toBeTruthy();
  expect(screen.getByText('Xác nhận trước 19/11 01:15')).toBeTruthy();
  expect(screen.getByText('Không phù hợp? Nhắn Zalo cho spa.')).toBeTruthy();
  expect(screen.getAllByRole('button')).toEqual([await confirmButton()]);
  expect(screen.queryByRole('link', { name: /hủy|từ chối/i })).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it('sends one POST for a double click and focuses the confirmed appointment heading', async () => {
  const result = Promise.withResolvers<Response>();
  const post = show(() => result.promise);
  const button = await confirmButton();
  act(() => {
    fireEvent.click(button);
    fireEvent.click(button);
  });
  expect(button.disabled).toBe(true);
  await act(async () => result.resolve(confirmed()));
  expect(post).toHaveBeenCalledTimes(1);
  const status = await screen.findByRole('status');
  const heading = within(status).getByRole('heading', {
    level: 2,
    name: 'Lịch hẹn đã được xác nhận',
  });
  expect(document.activeElement).toBe(heading);
  expect(within(status).getByText('20/11 01:15')).toBeTruthy();
  expect(status.querySelector('[aria-hidden="true"]')).toBeTruthy();
});

it('keeps confirmation disabled when the proposed slot is taken', async () => {
  const post = show(() => problem(409, 'SLOT_TAKEN'));
  fireEvent.click(await confirmButton());
  expect((await screen.findByRole('alert')).textContent).toContain(
    'Giờ này vừa kín, spa sẽ liên hệ lại.',
  );
  const button = await confirmButton();
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([
  [404, 'BOOKING_LINK_INVALID', 'Link không hợp lệ'],
  [403, 'BOOKING_DISABLED', 'tạm ngừng đặt lịch trực tuyến'],
])('shows the shared error screen for %i %s', async (status, code, text) => {
  show(() => problem(status, code));
  fireEvent.click(await confirmButton());
  expect((await screen.findByRole('alert')).textContent).toContain(text);
  expect(screen.getByRole('heading', { level: 1, name: 'Đặt lịch trực tuyến' })).toBeTruthy();
  expect(screen.queryByText(/Chăm sóc da|Spa Mộc/)).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it.each([
  [404, 'NOT_FOUND'],
  [403, 'FORBIDDEN'],
])('allows retry when HTTP %i has no public booking code', async (status, code) => {
  show(() => problem(status, code));
  fireEvent.click(await confirmButton());
  expect((await screen.findByRole('alert')).textContent).toContain('Không kết nối được');
  expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Thử lại' }).disabled).toBe(false);
});

it('shows a rate-limit notice without automatically retrying', async () => {
  const post = show(() => problem(429, 'RATE_LIMITED', { 'Retry-After': '1' }));
  const button = await confirmButton();
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await act(async () => {
    fireEvent.click(button);
  });
  expect(screen.getByRole('alert').textContent).toBe(
    'Bạn thao tác quá nhanh, thử lại sau ít phút.',
  );
  await act(() => vi.advanceTimersByTimeAsync(2_000));
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
});

it('retries a network failure when the customer clicks Thử lại', async () => {
  let attempts = 0;
  const post = show(() => {
    if (++attempts === 1) throw new TypeError('Failed to fetch');
    return confirmed();
  });
  fireEvent.click(await confirmButton());
  expect((await screen.findByRole('alert')).textContent).toContain('Không kết nối được');
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByRole('heading', { name: 'Lịch hẹn đã được xác nhận' });
  expect(post).toHaveBeenCalledTimes(2);
});

it('remembers an uncertain confirmation across rate limiting before a consumed-link response', async () => {
  let attempts = 0;
  const post = show(() => {
    if (++attempts === 1) throw new TypeError('Failed to fetch');
    if (attempts === 2) return problem(429, 'RATE_LIMITED');
    return problem(404, 'BOOKING_LINK_INVALID');
  });
  fireEvent.click(await confirmButton());
  fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Bạn thao tác quá nhanh, thử lại sau ít phút.');
  fireEvent.click(await confirmButton());
  const notice = await screen.findByText(/Có thể bạn đã xác nhận rồi|Link không hợp lệ/);
  expect(notice.textContent).toBe(
    'Có thể bạn đã xác nhận rồi. Vui lòng kiểm tra Zalo hoặc liên hệ spa.',
  );
  expect((await confirmButton()).disabled).toBe(true);
  expect(post).toHaveBeenCalledTimes(3);
});

it.each([
  [503, 'RATE_LIMIT_UNAVAILABLE'],
  [403, 'FORBIDDEN'],
])(
  'shows an invalid link after retrying a definitive HTTP %i %s response',
  async (status, code) => {
    let attempts = 0;
    show(() => (++attempts === 1 ? problem(status, code) : problem(404, 'BOOKING_LINK_INVALID')));
    fireEvent.click(await confirmButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    const notice = await screen.findByText(/Có thể bạn đã xác nhận rồi|Link không hợp lệ/);
    expect(notice.textContent).toContain('Link không hợp lệ');
    expect(screen.queryByRole('button')).toBeNull();
  },
);

const lostResponse = () => {
  throw new TypeError('Failed to fetch');
};

it.each([
  ['lost response', 404, 'BOOKING_LINK_INVALID', lostResponse],
  ['HTTP 500', 404, 'BOOKING_LINK_INVALID', () => problem(500, 'INTERNAL_SERVER_ERROR')],
  ['unreadable response', 404, 'BOOKING_LINK_INVALID', () => new Response('not JSON')],
  ['lost response', 403, 'BOOKING_DISABLED', lostResponse],
])(
  'preserves uncertainty after %s followed by HTTP %i %s',
  async (_initial, status, code, first) => {
    let attempts = 0;
    const post = show(() => (++attempts === 1 ? first() : problem(status, code)));
    fireEvent.click(await confirmButton());
    fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
    const notice = await screen.findByText(
      /Có thể bạn đã xác nhận rồi|Link không hợp lệ|tạm ngừng/,
    );
    expect(notice.textContent).toBe(
      'Có thể bạn đã xác nhận rồi. Vui lòng kiểm tra Zalo hoặc liên hệ spa.',
    );
    expect(screen.getByRole('heading', { name: 'Spa đề xuất giờ mới' })).toBeTruthy();
    expect(screen.queryByText(/Link không hợp lệ|Lịch hẹn đã được xác nhận/)).toBeNull();
    const button = await confirmButton();
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(post).toHaveBeenCalledTimes(2);
  },
);
