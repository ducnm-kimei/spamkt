// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, expect, it, vi } from 'vitest';
import { PublicBookingPage } from '../components/public-booking/public-booking-page';
import { ToastProvider } from '../components/ui/toast';
import { messages } from '../lib/i18n';
import type { operations } from '../lib/api/schema';
import { json, problem, uid } from './helpers/api-harness';

const token = 'a'.repeat(43);
const path = `/api/public/booking/${token}`;
const date = '2026-11-19';
const startsAt = `${date}T07:30:00Z`;
const endsAt = `${date}T08:00:00Z`;
const serviceId = uid(1);
const performerId = uid(3);
const consent = { text: 'Tôi đồng ý dùng thông tin này để đặt lịch.', version: 'v1' };
const now = Date.parse(`${date}T03:00:00Z`);
type View = operations['publicBookingView']['responses'][200]['content']['application/json'];
const booking: Extract<View, { kind: 'booking' }> = {
  kind: 'booking',
  tenant: { name: 'Spa Mộc' },
  branch: { name: 'Cơ sở Q1', openingHoursToday: [{ opensAt: '09:00', closesAt: '18:00' }] },
  customer: { displayName: 'Ngọc', phoneMasked: '09xx xxx 123' },
  consent,
  booking: { minDate: date, maxDate: '2026-11-25' },
  link: { expiresAt: '2026-11-25T00:00:00Z' },
  performers: [{ id: performerId, displayName: 'Lan' }],
  services: [
    { id: serviceId, name: 'Chăm sóc da', durationMinutes: 30, requiresDoctor: false },
    {
      id: uid(2),
      name: 'Peel da',
      durationMinutes: 60,
      requiresDoctor: true,
      referencePriceVnd: 250000,
    },
  ],
};

const meta = { startMode: 'step', exactStartAllowed: false, slotStepMinutes: 15 };

function show({
  view = () => json(booking),
  slots = () => json({ slots: [{ startsAt, endsAt }], ...meta }),
  hold = () =>
    new Response(
      JSON.stringify({
        startsAt,
        endsAt,
        expiresAt: new Date(now + 900_000).toISOString(),
      }),
      { headers: { 'Content-Type': 'application/json', date: new Date(now).toUTCString() } },
    ),
  submit = () => json({ serviceName: 'Chăm sóc chuyên sâu', startsAt, status: 'pending' }, 201),
}: Partial<Record<'view' | 'slots' | 'hold' | 'submit', () => Response>> = {}) {
  const calls: { path: string; request: Request; body: unknown; query: URLSearchParams }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (request: Request) => {
      const url = new URL(request.url);
      const route = url.pathname;
      expect(url.origin).toBe(window.location.origin);
      expect(route.startsWith(path)).toBe(true);
      expect(request.headers.has('Authorization')).toBe(false);
      expect(request.referrerPolicy).toBe('no-referrer');
      calls.push({
        path: route,
        request,
        body: request.method === 'POST' ? await request.json() : null,
        query: url.searchParams,
      });
      if (route === path && request.method === 'GET') return view();
      if (route === `${path}/slots` && request.method === 'GET') return slots();
      if (route === `${path}/hold` && request.method === 'POST') return hold();
      if (route === `${path}/requests` && request.method === 'POST') return submit();
      throw new Error('Unexpected public booking operation');
    }),
  );
  const client = new QueryClient();
  render(
    <IntlProvider locale="vi" messages={messages}>
      <QueryClientProvider client={client}>
        <ToastProvider>
          <PublicBookingPage token={token} />
        </ToastProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
  return calls;
}

const button = (name: string) => screen.getByRole<HTMLButtonElement>('button', { name });
const send = () => button('Xác nhận đặt lịch');
const agree = () => fireEvent.click(screen.getByRole('checkbox', { name: consent.text }));
async function chooseService() {
  fireEvent.click(await screen.findByRole('radio', { name: /Chăm sóc da/ }));
  fireEvent.click(button('Tiếp tục'));
}
async function chooseTime() {
  await chooseService();
  fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
}
async function confirm() {
  await chooseTime();
  await screen.findByRole('timer');
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it.each([
  [404, 'BOOKING_LINK_INVALID', /Link không hợp lệ/],
  [403, 'BOOKING_DISABLED', /tạm ngừng đặt lịch trực tuyến/],
  [429, 'RATE_LIMITED', /Bạn thao tác quá nhanh/],
])('shows a generic view error for HTTP %i', async (status, code, text) => {
  show({ view: () => problem(status, code) });
  expect((await screen.findByRole('alert')).textContent).toMatch(text);
  expect(screen.queryByText(booking.tenant.name)).toBeNull();
});

it('shows the empty service state', async () => {
  show({ view: () => json({ ...booking, services: [] }) });
  await screen.findByText('Cơ sở chưa mở đặt lịch trực tuyến cho dịch vụ nào.');
  expect(button('Tiếp tục').disabled).toBe(true);
});

it('only shows reference prices that exist and keeps the selected service on back', async () => {
  show();
  expect(
    await screen.findByRole('radio', { name: /Peel da.*Giá tham khảo 250\.000đ/ }),
  ).toBeTruthy();
  expect(screen.getByRole('radio', { name: 'Chăm sóc da 30 phút' })).toBeTruthy();
  await chooseService();
  expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1 }));
  fireEvent.click(button('Quay lại'));
  expect(screen.getByRole<HTMLInputElement>('radio', { name: /Chăm sóc da/ }).checked).toBe(true);
});

it('holds the selected slot and sends the performer filter and raw start time', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now + 60_000);
  const calls = show();
  await chooseService();
  fireEvent.change(screen.getByRole('combobox', { name: 'Chuyên viên' }), {
    target: { value: performerId },
  });
  const slot = await screen.findByRole('button', { name: '14:30' });
  expect(slot.getAttribute('aria-label')).toBe('14:30');
  fireEvent.click(slot);
  expect((await screen.findByRole('timer')).textContent).toContain('15:00');
  expect(
    Object.fromEntries(calls.filter((call) => call.path.endsWith('/slots')).at(-1)!.query),
  ).toEqual({
    service: serviceId,
    date,
    performer: performerId,
  });
  expect(calls.find((call) => call.path.endsWith('/hold'))?.body).toEqual({
    serviceId,
    startsAt,
    performerUserId: performerId,
  });
  expect(screen.getByText(/Cơ sở Q1 · Lan/)).toBeTruthy();
});

it('shows a toast and reloads slots when the hold loses a race', async () => {
  let loads = 0;
  show({
    slots: () => json({ slots: ++loads === 1 ? [{ startsAt, endsAt }] : [], ...meta }),
    hold: () => problem(409, 'SLOT_TAKEN'),
  });
  await chooseTime();
  const toast = await within(screen.getByRole('region', { name: 'Thông báo' })).findByRole('alert');
  expect(toast.textContent).toContain('Giờ này vừa có người đặt, chọn giờ khác.');
  await screen.findByText('Ngày này chưa còn giờ trống, chọn ngày khác.');
  expect(loads).toBe(2);
});

it('shows the generic thank-you page when holding a slot finds an already-open request', async () => {
  const calls = show({ hold: () => problem(409, 'BOOKING_ALREADY_OPEN') });
  await chooseTime();
  const heading = await screen.findByText(
    'Bạn đang có một yêu cầu đặt lịch với spa. Vui lòng kiểm tra Zalo hoặc liên hệ spa.',
  );
  expect(heading.tagName).toBe('H2');
  expect(document.activeElement).toBe(heading);
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText(/Chăm sóc da|14:30|Cơ sở Q1/)).toBeNull();
  expect(calls.filter((call) => call.request.method === 'POST').map((call) => call.path)).toEqual([
    `${path}/hold`,
  ]);
});

it('shows Retry-After without retrying a rate-limited hold', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  const calls = show({ hold: () => problem(429, 'RATE_LIMITED', { 'Retry-After': '12' }) });
  await chooseTime();
  expect((await screen.findByRole('alert')).textContent).toContain('sau 12 giây');
  await act(() => vi.advanceTimersByTimeAsync(20_000));
  expect(calls.filter((call) => call.request.method === 'POST')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('disables submission before consent and when the hold expires', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
  vi.setSystemTime(now);
  show();
  await confirm();
  expect(send().disabled).toBe(true);
  agree();
  expect(send().disabled).toBe(false);
  act(() => vi.advanceTimersByTime(900_000));
  expect(screen.getByRole('status').textContent).toContain('Đã hết thời gian giữ chỗ');
  expect(send().disabled).toBe(true);
});

it('disables submission without a consent version', async () => {
  show({ view: () => json({ ...booking, consent: { ...consent, version: null } }) });
  await confirm();
  expect(screen.getByRole('alert').textContent).toContain('tạm ngừng đặt lịch trực tuyến');
  expect(send().disabled).toBe(true);
});

it('submits with an idempotency key, omits a blank phone, and focuses the receipt', async () => {
  const calls = show();
  await confirm();
  agree();
  fireEvent.click(send());
  const heading = await screen.findByRole('heading', {
    level: 2,
    name: 'Yêu cầu đặt lịch đã được gửi',
  });
  expect(document.activeElement).toBe(heading);
  expect(screen.getByText('Chăm sóc chuyên sâu · 19/11 lúc 14:30')).toBeTruthy();
  const request = calls.find((call) => call.path.endsWith('/requests'));
  expect(request?.request.headers.get('Idempotency-Key')).toMatch(/^[a-f0-9-]{36}$/);
  expect(request?.body).toEqual({ serviceId, consent: true, consentTextVersion: consent.version });
});

it('uses the same idempotency key for a network retry', async () => {
  let attempts = 0;
  const calls = show({
    submit: () => {
      if (++attempts === 1) throw new TypeError('Failed to fetch');
      return json({ serviceName: 'Chăm sóc da', startsAt, status: 'pending' }, 201);
    },
  });
  await confirm();
  agree();
  fireEvent.click(send());
  fireEvent.click(await screen.findByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Yêu cầu đặt lịch đã được gửi');
  const keys = calls
    .filter((call) => call.path.endsWith('/requests'))
    .map(({ request }) => request.headers.get('Idempotency-Key'));
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});

it('thanks the customer without exposing any details when a request is already open', async () => {
  show({ submit: () => problem(409, 'BOOKING_ALREADY_OPEN') });
  await confirm();
  agree();
  fireEvent.click(send());
  await screen.findByText(
    'Bạn đang có một yêu cầu đặt lịch với spa. Vui lòng kiểm tra Zalo hoặc liên hệ spa.',
  );
  expect(screen.queryByText(/Chăm sóc da|14:30|Cơ sở Q1/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Xác nhận đặt lịch' })).toBeNull();
});

it('disables submitting a taken slot and lets the customer choose another time', async () => {
  let loads = 0;
  show({
    slots: () => json({ slots: ++loads === 1 ? [{ startsAt, endsAt }] : [], ...meta }),
    submit: () => problem(409, 'SLOT_TAKEN'),
  });
  await confirm();
  agree();
  fireEvent.click(send());
  expect((await screen.findByRole('alert')).textContent).toContain('chọn giờ khác');
  expect(send().disabled).toBe(true);
  fireEvent.click(button('Quay lại chọn giờ'));
  await screen.findByText('Ngày này chưa còn giờ trống, chọn ngày khác.');
  expect(loads).toBe(2);
});

it('links invalid phone feedback to the field and rotates the key after an edit', async () => {
  const calls = show({ submit: () => problem(422, 'INVALID_PHONE') });
  await confirm();
  const phone = screen.getByRole('textbox', { name: 'Số điện thoại' });
  fireEvent.change(phone, { target: { value: '123' } });
  agree();
  fireEvent.click(send());
  const alert = await screen.findByRole('alert');
  expect(phone.getAttribute('aria-invalid')).toBe('true');
  expect(phone.getAttribute('aria-describedby')).toBe(alert.id);
  fireEvent.change(phone, { target: { value: '456' } });
  fireEvent.click(send());
  await waitFor(() =>
    expect(calls.filter((call) => call.path.endsWith('/requests'))).toHaveLength(2),
  );
  const keys = calls
    .filter((call) => call.path.endsWith('/requests'))
    .map(({ request }) => request.headers.get('Idempotency-Key'));
  expect(keys[1]).not.toBe(keys[0]);
  await screen.findByRole('alert');
});
