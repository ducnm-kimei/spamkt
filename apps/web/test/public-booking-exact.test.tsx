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
  services: [{ id: serviceId, name: 'Chăm sóc da', durationMinutes: 30, requiresDoctor: false }],
};

const meta = { startMode: 'exact', exactStartAllowed: true, slotStepMinutes: 15 };
const stepMeta = { startMode: 'step', exactStartAllowed: false, slotStepMinutes: 15 };
const holdResponse = () =>
  new Response(
    JSON.stringify({
      startsAt,
      endsAt,
      expiresAt: new Date(now + 900_000).toISOString(),
    }),
    { headers: { 'Content-Type': 'application/json', date: new Date(now).toUTCString() } },
  );

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function show({
  view = () => json(booking),
  slots = () => json({ slots: [{ startsAt, endsAt }], ...meta }),
  hold = () => holdResponse(),
}: Partial<Record<'view' | 'slots' | 'hold', () => Response | Promise<Response>>> = {}) {
  const calls: { path: string; request: Request; body: unknown }[] = [];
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
      });
      if (route === path && request.method === 'GET') return view();
      if (route === `${path}/slots` && request.method === 'GET') return slots();
      if (route === `${path}/hold` && request.method === 'POST') return hold();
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
const exactInput = () => screen.findByLabelText<HTMLInputElement>('Giờ cụ thể');
const slotsGets = (calls: { path: string; request: Request }[]) =>
  calls.filter((call) => call.path.endsWith('/slots') && call.request.method === 'GET');

async function chooseService() {
  fireEvent.click(await screen.findByRole('radio', { name: /Chăm sóc da/ }));
  fireEvent.click(button('Tiếp tục'));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('holds an exact typed time on a full minute and moves to confirmation', async () => {
  const calls = show();
  await chooseService();
  fireEvent.change(await exactInput(), { target: { value: '09:15' } });
  fireEvent.click(button('Chọn giờ này'));
  expect(await screen.findByRole('timer')).toBeTruthy();
  expect(calls.find((call) => call.path.endsWith('/hold'))?.body).toEqual({
    serviceId,
    startsAt: '2026-11-19T02:15:00.000Z',
  });
});

it('sends the selected performer with an exact typed time', async () => {
  const calls = show();
  await chooseService();
  fireEvent.change(await screen.findByRole('combobox', { name: 'Chuyên viên' }), {
    target: { value: performerId },
  });
  fireEvent.change(await exactInput(), { target: { value: '09:20' } });
  fireEvent.click(button('Chọn giờ này'));
  expect(await screen.findByRole('timer')).toBeTruthy();
  expect(calls.find((call) => call.path.endsWith('/hold'))?.body).toEqual({
    serviceId,
    startsAt: '2026-11-19T02:20:00.000Z',
    performerUserId: performerId,
  });
});

it('keeps the step flow unchanged when exact start is not allowed', async () => {
  const calls = show({
    slots: () => json({ slots: [{ startsAt, endsAt }], ...stepMeta }),
  });
  await chooseService();
  const slot = await screen.findByRole('button', { name: '14:30' });
  expect(screen.queryByLabelText('Giờ cụ thể')).toBeNull();
  fireEvent.click(slot);
  expect(await screen.findByRole('timer')).toBeTruthy();
  expect(calls.find((call) => call.path.endsWith('/hold'))?.body).toEqual({
    serviceId,
    startsAt,
  });
});

it('holds a suggested slot without changing the typed time field', async () => {
  const pending = deferred<Response>();
  const calls = show({ hold: () => pending.promise });
  await chooseService();
  const input = await exactInput();
  fireEvent.change(input, { target: { value: '09:15' } });
  fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
  await waitFor(() => expect(input.disabled).toBe(true));
  expect((await exactInput()).value).toBe('09:15');
  await act(async () => pending.resolve(holdResponse()));
  expect(await screen.findByRole('timer')).toBeTruthy();
  expect(calls.find((call) => call.path.endsWith('/hold'))?.body).toEqual({
    serviceId,
    startsAt,
  });
});

it('shows the exact time field together with the no-slots message', async () => {
  show({ slots: () => json({ slots: [], ...meta }) });
  await chooseService();
  expect(await screen.findByText('Ngày này chưa còn giờ trống, chọn ngày khác.')).toBeTruthy();
  expect(await exactInput()).toBeTruthy();
});

it('disables the exact submit until a valid time is entered and while holding', async () => {
  const pending = deferred<Response>();
  show({ hold: () => pending.promise });
  await chooseService();
  const submit = () => button('Chọn giờ này');
  const submitButton = await screen.findByRole<HTMLButtonElement>('button', {
    name: 'Chọn giờ này',
  });
  expect(submitButton.disabled).toBe(true);
  fireEvent.change(await exactInput(), { target: { value: '09:15' } });
  expect(submit().disabled).toBe(false);
  fireEvent.click(submit());
  await waitFor(() => expect(submit().disabled).toBe(true));
  expect((await exactInput()).disabled).toBe(true);
  await act(async () => pending.resolve(holdResponse()));
  await screen.findByRole('timer');
});

it('toasts and refetches slots when a typed time loses a race', async () => {
  const calls = show({ hold: () => problem(409, 'SLOT_TAKEN') });
  await chooseService();
  fireEvent.change(await exactInput(), { target: { value: '09:15' } });
  fireEvent.click(button('Chọn giờ này'));
  const toast = await within(screen.getByRole('region', { name: 'Thông báo' })).findByRole('alert');
  expect(toast.textContent).toContain('Giờ này vừa có người đặt, chọn giờ khác.');
  await waitFor(() => expect(slotsGets(calls)).toHaveLength(2));
  expect(screen.queryByRole('timer')).toBeNull();
  expect((await exactInput()).value).toBe('09:15');
});

it('shows the exact-time notice and refetches slots when the start is not on a step', async () => {
  const calls = show({ hold: () => problem(422, 'START_NOT_ON_STEP') });
  await chooseService();
  fireEvent.change(await exactInput(), { target: { value: '09:15' } });
  fireEvent.click(button('Chọn giờ này'));
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Giờ này chưa nhận đặt trực tuyến, vui lòng chọn giờ khác.');
  expect(alert.textContent).not.toContain('Không kết nối được');
  await waitFor(() => expect(slotsGets(calls)).toHaveLength(2));
});
