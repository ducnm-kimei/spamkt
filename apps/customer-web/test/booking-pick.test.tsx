// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useReducer } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { BookingPick } from '../components/booking-pick';
import {
  initialBooking,
  reduce,
  type BookingAction,
  type BookingState,
} from '../lib/booking/state';
import { PortalQueryProvider } from '../lib/portal/public';

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (code: string, status: number) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);

const branch = (n: number) => ({
  id: uid(n),
  name: `Cơ sở ${n}`,
  address: null,
  publicPhoneE164: null,
  zaloUrl: null,
});
const detail = {
  id: uid(1),
  name: 'Cơ sở 1',
  address: null,
  publicPhoneE164: null,
  zaloUrl: null,
  openingHours: [],
  closures: [],
  services: [{ id: uid(5), name: 'Trị nám', category: 'Điều trị', durationMinutes: 60 }],
};
const SLOT = { startsAt: '2026-12-10T07:30:00Z', endsAt: '2026-12-10T08:30:00Z' };
const slotsBody = (slots: unknown[]) => ({
  exactStartAllowed: false,
  slotStepMinutes: 30,
  startMode: 'step',
  slots,
});

function stub(handler: (path: string) => Response) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      return handler(new URL(url).pathname);
    }),
  );
  return urls;
}

const seen: { state: BookingState; actions: BookingAction[] } = {
  state: initialBooking,
  actions: [],
};

function Harness({ initial = initialBooking }: Readonly<{ initial?: BookingState }>) {
  const [state, dispatch] = useReducer((s: BookingState, a: BookingAction) => {
    seen.actions.push(a);
    return reduce(s, a);
  }, initial);
  seen.state = state;
  return <BookingPick dispatch={dispatch} state={state} />;
}

const mount = (initial?: BookingState) =>
  render(
    <PortalQueryProvider>
      <Harness initial={initial} />
    </PortalQueryProvider>,
  );

const routes =
  (branches: unknown[], slots: () => Response) =>
  (path: string): Response => {
    if (path.endsWith('/portal/public/branches')) return json({ branches });
    if (path.includes('/portal/public/branches/')) return json(detail);
    if (path.endsWith('/portal/public/slots')) return slots();
    return problem('NOT_FOUND', 404);
  };

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  seen.state = initialBooking;
  seen.actions = [];
});

it('hides the branch choice with one branch and picks it', async () => {
  stub(routes([branch(1)], () => json(slotsBody([SLOT]))));
  mount();
  await screen.findByText('Trị nám');
  expect(screen.queryByRole('radio', { name: 'Cơ sở 1' })).toBeNull();
  expect(seen.state.branchId).toBe(uid(1));
});

it('shows radios with two branches', async () => {
  stub(routes([branch(1), branch(2)], () => json(slotsBody([]))));
  mount();
  expect(await screen.findByRole('radio', { name: 'Cơ sở 2' })).toBeTruthy();
  expect(seen.state.branchId).toBeNull();
});

it('requests slots once per service pick and selects a slot', async () => {
  const urls = stub(routes([branch(1)], () => json(slotsBody([SLOT]))));
  mount();
  fireEvent.click(await screen.findByRole('radio', { name: 'Trị nám' }));
  const slot = await screen.findByRole('radio', { name: '14:30' });
  expect(urls.filter((u) => u.includes('/portal/public/slots'))).toHaveLength(1);
  expect(screen.getAllByRole('button', { pressed: true })).toHaveLength(1);
  fireEvent.click(slot);
  await waitFor(() => expect(seen.state.startsAt).toBe(SLOT.startsAt));
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(document.querySelector('input[type=time]')).toBeNull();
});

it('says the day is full and offers the next day', async () => {
  stub(routes([branch(1)], () => json(slotsBody([]))));
  mount();
  fireEvent.click(await screen.findByRole('radio', { name: 'Trị nám' }));
  expect((await screen.findByText('Hết chỗ trong ngày')).getAttribute('role')).toBe('status');
  const before = seen.state.date;
  fireEvent.click(screen.getByRole('button', { name: 'Xem ngày kế' }));
  await waitFor(() => expect(seen.state.date).not.toBe(before));
});

it('shows a loading status while slots load', async () => {
  stub(routes([branch(1)], () => new Promise(() => {}) as unknown as Response));
  mount();
  fireEvent.click(await screen.findByRole('radio', { name: 'Trị nám' }));
  expect(await screen.findByRole('status', { name: 'Đang tải giờ trống' })).toBeTruthy();
});

it('clears the selection on 404 NOT_FOUND', async () => {
  stub(routes([branch(1)], () => problem('NOT_FOUND', 404)));
  mount();
  fireEvent.click(await screen.findByRole('radio', { name: 'Trị nám' }));
  await waitFor(() => expect(seen.state.notice).toBe('notFound'));
  expect(seen.state.serviceId).toBeNull();
});

it('only shows the closed notice on 404 PORTAL_UNAVAILABLE', async () => {
  stub(routes([branch(1)], () => problem('PORTAL_UNAVAILABLE', 404)));
  mount();
  fireEvent.click(await screen.findByRole('radio', { name: 'Trị nám' }));
  await screen.findByText('App của spa chưa mở.');
  await waitFor(() => expect(screen.queryByRole('radiogroup')).toBeNull());
  expect(seen.state.notice).toBeNull();
  expect(seen.state.serviceId).toBe(uid(5));
});

it('shows an alert with retry on 500', async () => {
  stub(routes([branch(1)], () => problem('INTERNAL', 500)));
  mount();
  fireEvent.click(await screen.findByRole('radio', { name: 'Trị nám' }));
  expect(await screen.findByRole('alert', {}, { timeout: 10_000 })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
}, 15_000);

it('clears a restored service the branch does not offer', async () => {
  stub(routes([branch(1)], () => json(slotsBody([]))));
  await act(async () => {
    mount({ ...initialBooking, branchId: uid(1), serviceId: uid(99) });
  });
  await waitFor(() => expect(seen.state.serviceId).toBeNull());
});
