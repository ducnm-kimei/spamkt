// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BookingFlow } from '../components/booking-flow';
import { PortalQueryProvider } from '../lib/portal/public';
import { clearDraft, DRAFT_KEY, loadDraft, saveDraft } from '../lib/return-flow';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  usePathname: () => '/dat-lich',
  useRouter: () => ({ replace }),
}));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const B = uid(1);
const S = uid(5);
const HOLD = uid(9);
const START = '2026-12-18T03:00:00.000Z';
const END = '2026-12-18T04:00:00.000Z';
const NOTE = 'Ghi chú riêng tư';

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
const problem = (code: string, status: number, headers: Record<string, string> = {}) =>
  json(
    { type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' },
    status,
    headers,
  );

const branchDetail = {
  id: B,
  name: 'Cơ sở Quận 1',
  address: null,
  publicPhoneE164: null,
  zaloUrl: null,
  openingHours: [],
  closures: [],
  services: [{ id: S, name: 'Trị nám', category: null, durationMinutes: 60 }],
};
const slotsBody = {
  exactStartAllowed: false,
  slotStepMinutes: 30,
  startMode: 'step',
  slots: [{ startsAt: START, endsAt: END }],
};
const appointment = {
  id: uid(20),
  branchName: 'Cơ sở Quận 1',
  serviceName: 'Trị nám',
  startsAt: START,
  endsAt: END,
  status: 'pending',
  proposal: null,
  version: 1,
};

interface Call {
  path: string;
  method: string;
  key: string | null;
  body: unknown;
}
interface World {
  calls: Call[];
  me: () => Response;
  hold: () => Response | Promise<Response>;
  appt: () => Response | Promise<Response>;
  expiresAt: () => string;
}
let world: World;
let holdCounter = 0;

const count = (path: string, method = 'POST') =>
  world.calls.filter((c) => c.path === path && c.method === method);

function install() {
  holdCounter = 0;
  world = {
    calls: [],
    me: () => json({ id: uid(30), displayName: 'Khách' }),
    hold: () => {
      holdCounter += 1;
      return json({
        holdId: holdCounter === 1 ? HOLD : uid(40 + holdCounter),
        startsAt: START,
        endsAt: END,
        expiresAt: world.expiresAt(),
      });
    },
    appt: () => json(appointment, 201),
    expiresAt: () => new Date(Date.now() + 15 * 60_000).toISOString(),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      const path = new URL(req.url).pathname.replace(/^\/api/, '');
      const text = req.method === 'POST' ? await req.clone().text() : '';
      world.calls.push({
        path,
        method: req.method,
        key: req.headers.get('idempotency-key'),
        body: text === '' ? null : JSON.parse(text),
      });
      if (path === '/portal/public/home') return json({});
      if (path === '/portal/me') return world.me();
      if (path === '/portal/public/branches')
        return json({ branches: [{ ...branchDetail, services: undefined }] });
      if (path === `/portal/public/branches/${B}`) return json(branchDetail);
      if (path === '/portal/public/slots') return json(slotsBody);
      if (path === '/portal/me/holds') return world.hold();
      if (path === '/portal/me/appointments') return world.appt();
      return problem('NOT_FOUND', 404);
    }),
  );
}

const mount = () =>
  render(
    <PortalQueryProvider>
      <BookingFlow />
    </PortalQueryProvider>,
  );

const submitButton = () => screen.findByRole('button', { name: 'Đặt lịch' });

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  vi.setSystemTime(new Date('2026-12-17T03:00:00Z'));
  sessionStorage.clear();
  replace.mockClear();
  install();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function atStep3() {
  saveDraft({ branchId: B, serviceId: S, startsAt: START });
  mount();
  return submitButton();
}

it('guest at step 3 sees the summary and a login link and takes no hold', async () => {
  world.me = () => problem('UNAUTHENTICATED', 401);
  saveDraft({ branchId: B, serviceId: S, startsAt: START });
  mount();
  const link = await screen.findByRole('link', { name: 'Đăng nhập để đặt' });
  expect(link.getAttribute('href')).toBe('/dang-nhap?tiep-tuc=/dat-lich');
  await screen.findByText('Trị nám');
  expect(count('/portal/me/holds')).toHaveLength(0);
  expect(loadDraft()).toMatchObject({ branchId: B, serviceId: S, startsAt: START });
});

it('a failed /me (500) shows an alert with retry, no login link and no hold', async () => {
  world.me = () => problem('INTERNAL', 500);
  saveDraft({ branchId: B, serviceId: S, startsAt: START });
  mount();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('Không tải được');
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: /Đăng nhập/ })).toBeNull();
  expect(count('/portal/me/holds')).toHaveLength(0);
  world.me = () => json({ id: uid(30), displayName: 'Khách' });
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(count('/portal/me/holds')).toHaveLength(1));
});

it('a 401 /me is a guest: one request, login link, no retry', async () => {
  world.me = () => problem('UNAUTHENTICATED', 401);
  saveDraft({ branchId: B, serviceId: S, startsAt: START });
  mount();
  await screen.findByRole('link', { name: 'Đăng nhập để đặt' });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(count('/portal/me', 'GET')).toHaveLength(1);
  expect(screen.queryByRole('alert')).toBeNull();
});

it('a stored draft with a past startsAt returns to the time step', async () => {
  saveDraft({ branchId: B, serviceId: S, startsAt: '2026-12-16T03:00:00.000Z' });
  mount();
  expect((await screen.findByRole('heading', { level: 2 })).textContent).toBe('Giờ');
  expect(count('/portal/me/holds')).toHaveLength(0);
});

it('the note box caps at 500 characters and a 501 count shows an alert', async () => {
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  const box = screen.getByRole('textbox') as HTMLTextAreaElement;
  expect(box.maxLength).toBe(500);
  expect(box.getAttribute('aria-invalid')).toBeNull();
  fireEvent.change(box, { target: { value: 'a'.repeat(501) } });
  expect(box.getAttribute('aria-invalid')).toBe('true');
  expect(screen.getByRole('alert').textContent).toContain('quá dài');
  expect(box.getAttribute('aria-describedby')).toContain('khach-note-error');
});

it('restores a draft, takes exactly one hold and shows the clock', async () => {
  const button = await atStep3();
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  const holds = count('/portal/me/holds');
  expect(holds).toHaveLength(1);
  expect(holds[0]!.body).toEqual({ branchId: B, serviceId: S, startsAt: START });
  expect(screen.getByRole('timer').textContent).toContain('15:00');
  expect(loadDraft()).toMatchObject({ branchId: B, serviceId: S, startsAt: START });
});

it('an invalid stored startsAt is ignored without throwing', async () => {
  sessionStorage.setItem(
    DRAFT_KEY,
    JSON.stringify({ v: 1, branchId: B, serviceId: S, startsAt: 'x', savedAt: Date.now() }),
  );
  mount();
  expect(await screen.findByRole('heading', { level: 2 })).toBeTruthy();
  expect(count('/portal/me/holds')).toHaveLength(0);
});

it('submits {holdId, serviceId, note} with one key, shows done and clears the draft', async () => {
  const button = await atStep3();
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: NOTE } });
  fireEvent.click(button);
  expect(await screen.findByText('Đã gửi yêu cầu')).toBeTruthy();
  const posts = count('/portal/me/appointments');
  expect(posts).toHaveLength(1);
  expect(posts[0]!.key).toHaveLength(36);
  expect(posts[0]!.body).toEqual({ holdId: HOLD, serviceId: S, note: NOTE });
  expect(loadDraft()).toBeNull();
  expect(JSON.stringify(Object.entries(sessionStorage))).not.toContain(NOTE);
  expect(screen.getByRole('status').textContent).toContain('Chờ spa xác nhận.');
});

it('a double click sends one request', async () => {
  const button = await atStep3();
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText('Đã gửi yêu cầu');
  expect(count('/portal/me/appointments')).toHaveLength(1);
});

it('a network error then retry reuses the same key and holdId', async () => {
  const button = await atStep3();
  await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  world.appt = () => Promise.reject(new TypeError('offline'));
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('Kiểm tra mạng');
  expect(screen.queryByText('Đã gửi yêu cầu')).toBeNull();
  world.appt = () => json(appointment, 201);
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Đã gửi yêu cầu');
  const posts = count('/portal/me/appointments');
  expect(posts).toHaveLength(2);
  expect(posts[1]!.key).toBe(posts[0]!.key);
  expect((posts[1]!.body as { holdId: string }).holdId).toBe(HOLD);
});

it.each([
  ['submit', 'SLOT_TAKEN', 'Giờ này vừa có người đặt'],
  ['submit', 'HOLD_EXPIRED', 'Giữ chỗ đã hết'],
  ['hold', 'SLOT_TAKEN', 'Giờ này vừa có người đặt'],
])(
  '%s %s goes back to step 2, refreshes slots and the next hold has a new key',
  async (where, code, text) => {
    saveDraft({ branchId: B, serviceId: S });
    mount();
    await waitFor(() => expect(count('/portal/public/slots', 'GET').length).toBeGreaterThan(0));
    const before = count('/portal/public/slots', 'GET').length;
    if (where === 'hold') world.hold = () => problem(code, 409);
    fireEvent.click(await screen.findByRole('radio', { name: /\d/ }));
    if (where === 'submit') {
      const button = await submitButton();
      await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
      world.appt = () => problem(code, 409);
      fireEvent.click(button);
    }
    expect((await screen.findByRole('alert')).textContent).toContain(text);
    expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Giờ');
    await waitFor(() =>
      expect(count('/portal/public/slots', 'GET').length).toBeGreaterThan(before),
    );
    world.hold = () =>
      json({ holdId: uid(77), startsAt: START, endsAt: END, expiresAt: world.expiresAt() });
    world.appt = () => json(appointment, 201);
    fireEvent.click(await screen.findByRole('radio', { name: /\d/ }));
    const button = await submitButton();
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(button);
    await screen.findByText('Đã gửi yêu cầu');
    const posts = count('/portal/me/appointments');
    expect(posts.at(-1)!.key).toHaveLength(36);
    if (posts.length === 2) expect(posts[1]!.key).not.toBe(posts[0]!.key);
    expect((posts.at(-1)!.body as { holdId: string }).holdId).toBe(uid(77));
  },
);

it('the clock disables submit at expiresAt and announces it', async () => {
  const expires = new Date(Date.now() + 120_000).toISOString();
  world.expiresAt = () => expires;
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  await act(async () => {
    vi.setSystemTime(Date.parse(expires) - 1);
    await vi.advanceTimersByTimeAsync(1);
  });
  await act(async () => {
    vi.setSystemTime(Date.parse(expires));
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect((await screen.findByRole('alert')).textContent).toContain('Giữ chỗ đã hết');
  expect(screen.getByRole('heading', { level: 2 }).textContent).toBe('Giờ');
  expect(document.querySelector('[aria-live=polite]')?.textContent).toBe('Giữ chỗ đã hết');
});

it('TOO_MANY_PENDING links to the appointments and offers no retry', async () => {
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  world.appt = () => problem('TOO_MANY_PENDING', 409);
  fireEvent.click(button);
  const alert = await screen.findByRole('alert');
  expect(alert.querySelector('a')?.getAttribute('href')).toBe('/lich-hen');
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  expect((screen.getByRole('button', { name: 'Đặt lịch' }) as HTMLButtonElement).disabled).toBe(
    true,
  );
});

it.each(['hold', 'submit'])('401 on %s redirects to login and keeps the draft', async (where) => {
  if (where === 'hold') {
    world.hold = () => problem('UNAUTHENTICATED', 401);
    saveDraft({ branchId: B, serviceId: S, startsAt: START });
    mount();
  } else {
    const button = (await atStep3()) as HTMLButtonElement;
    await waitFor(() => expect(button.disabled).toBe(false));
    world.appt = () => problem('UNAUTHENTICATED', 401);
    fireEvent.click(button);
  }
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap?tiep-tuc=/dat-lich'));
  expect(loadDraft()).toMatchObject({ branchId: B, serviceId: S, startsAt: START });
});

it('a hold 404 NOT_FOUND clears the draft and returns to step 1', async () => {
  world.hold = () => problem('NOT_FOUND', 404);
  saveDraft({ branchId: B, serviceId: S, startsAt: START });
  mount();
  await screen.findByRole('alert');
  await waitFor(() => expect(loadDraft()).toBeNull());
});

it('PORTAL_UNAVAILABLE shows only the closed notice', async () => {
  world.hold = () => problem('PORTAL_UNAVAILABLE', 404);
  saveDraft({ branchId: B, serviceId: S, startsAt: START });
  mount();
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
});

it('429 shows the seconds, disables retry, then retries with the same key', async () => {
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  world.appt = () => problem('RATE_LIMITED', 429, { 'retry-after': '3' });
  fireEvent.click(button);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain('3 giây');
  expect(alert.textContent).not.toContain('{seconds}');
  const retry = screen.getByRole('button', { name: 'Thử lại' }) as HTMLButtonElement;
  expect(retry.disabled).toBe(true);
  world.appt = () => json(appointment, 201);
  await act(async () => {
    await vi.advanceTimersByTimeAsync(3100);
  });
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await screen.findByText('Đã gửi yêu cầu');
  const posts = count('/portal/me/appointments');
  expect(posts[1]!.key).toBe(posts[0]!.key);
});

it.each([
  ['500', () => problem('INTERNAL', 500)],
  ['html 200', () => new Response('<html></html>', { status: 200 })],
])('%s shows an error and never done', async (_name, make) => {
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  world.appt = make;
  fireEvent.click(button);
  expect((await screen.findByRole('alert')).textContent).toContain('Không gửi được');
  expect(screen.queryByText('Đã gửi yêu cầu')).toBeNull();
});

it('the note counter allows 500 characters and blocks 501', async () => {
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a'.repeat(500) } });
  expect(screen.getByText('500/500')).toBeTruthy();
  expect(button.disabled).toBe(false);
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'a'.repeat(501) } });
  expect(screen.getByText('501/500')).toBeTruthy();
  expect(button.disabled).toBe(true);
});

it('is accessible: step marker, timer, focused heading and no cancel control', async () => {
  const button = (await atStep3()) as HTMLButtonElement;
  await waitFor(() => expect(button.disabled).toBe(false));
  expect(document.querySelector('ol [aria-current=step]')?.textContent).toBe('Xác nhận');
  expect(screen.getByRole('timer')).toBeTruthy();
  expect(document.activeElement?.tagName).toBe('H2');
  expect(screen.queryByRole('button', { name: /hủy/i })).toBeNull();
  expect(screen.queryByRole('link', { name: /hủy/i })).toBeNull();
});

it('shows a loading status while the home loads', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => undefined)),
  );
  mount();
  expect(screen.getByRole('status')).toBeTruthy();
  clearDraft();
});
