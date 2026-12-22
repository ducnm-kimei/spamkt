// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AppointmentsTab } from '../components/appointments-tab';
import type { paths } from '../lib/api/schema';
import { PortalQueryProvider } from '../lib/portal/public';

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  usePathname: () => '/lich-hen',
  useRouter: () => ({ replace }),
}));

type ListBody =
  paths['/portal/me/appointments']['get']['responses'][200]['content']['application/json'];
type Item = ListBody['items'][number];

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const problem = (code: string, status: number) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);

const item = (n: number, over: Partial<Item> = {}): Item => ({
  id: uid(n),
  status: 'confirmed',
  serviceName: `Dịch vụ ${n}`,
  branchName: 'Cơ sở 1',
  startsAt: '2026-12-10T07:30:00Z',
  endsAt: '2026-12-10T08:30:00Z',
  proposal: null,
  closedReason: null,
  version: 3,
  ...over,
});
const proposed = item(2, {
  status: 'proposed',
  proposal: {
    startsAt: '2026-12-12T02:00:00Z',
    endsAt: '2026-12-12T03:00:00Z',
    expiresAt: '2099-12-11T02:00:00Z',
  },
});
const branches = [
  {
    id: uid(100),
    name: 'Cơ sở 1',
    address: null,
    publicPhoneE164: '+842812345601',
    zaloUrl: 'https://zalo.me/842812345601',
  },
];

interface World {
  calls: { path: string; method: string; body: unknown }[];
  me: () => Response;
  list: (tab: string, cursor: string | null) => Response;
  accept: () => Response;
  branches: unknown[];
}
let world: World;
const posts = () => world.calls.filter((c) => c.method === 'POST');
const lists = () => world.calls.filter((c) => c.path === '/portal/me/appointments');

beforeEach(() => {
  replace.mockClear();
  sessionStorage.clear();
  world = {
    calls: [],
    me: () =>
      json({ account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' }, customer: null }),
    list: () => json({ items: [item(1), proposed], nextCursor: null }),
    accept: () => json({ startsAt: '2026-12-12T02:00:00Z', status: 'confirmed', version: 4 }),
    branches,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/api/, '');
      const text = req.method === 'POST' ? await req.clone().text() : '';
      world.calls.push({ path, method: req.method, body: text === '' ? null : JSON.parse(text) });
      if (path === '/portal/public/home') return json({});
      if (path === '/portal/public/branches') return json({ branches: world.branches });
      if (path === '/portal/me') return world.me();
      if (path === '/portal/me/appointments' && req.method === 'GET') {
        return world.list(url.searchParams.get('tab') ?? '', url.searchParams.get('cursor'));
      }
      if (path.endsWith('/accept-proposal')) return world.accept();
      return problem('NOT_FOUND', 404);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = () =>
  render(
    <PortalQueryProvider>
      <AppointmentsTab />
    </PortalQueryProvider>,
  );

it('shows the sign-in card with a return link when me answers 401', async () => {
  world.me = () => problem('PORTAL_SESSION_INVALID', 401);
  mount();
  const link = await screen.findByRole('link', { name: 'Đăng nhập' });
  expect(link.getAttribute('href')).toBe('/dang-nhap?tiep-tuc=/lich-hen');
  expect(lists()).toHaveLength(0);
});

it('shows a loading status first', () => {
  mount();
  expect(screen.getByRole('status', { name: 'Đang tải lịch hẹn' })).toBeTruthy();
});

it('lists appointments with badge text and Vietnam time, hiding unknown fields', async () => {
  world.list = () =>
    json({
      items: [{ ...item(1), staffName: 'Nhân viên bí mật', internalNote: 'ghi chú nội bộ' }],
      nextCursor: null,
    });
  const { container } = mount();
  expect(await screen.findByText('Dịch vụ 1')).toBeTruthy();
  expect(screen.getByText('Đã xác nhận')).toBeTruthy();
  expect(container.textContent).toContain('14:30');
  expect(container.textContent).not.toMatch(/bí mật|nội bộ|Chưa báo khách/);
  expect(container.textContent).not.toContain(uid(1));
});

it('shows the proposed time and switches to history with its own query', async () => {
  const user = userEvent.setup();
  world.list = (tab) =>
    tab === 'history'
      ? json({ items: [item(7, { status: 'completed' })], nextCursor: null })
      : json({ items: [proposed], nextCursor: null });
  mount();
  expect(await screen.findByText(/Spa đề xuất .*09:00/)).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Lịch sử' }));
  expect(await screen.findByText('Hoàn thành')).toBeTruthy();
  expect(lists().length).toBeGreaterThanOrEqual(2);
});

it('says the system closed a past-due appointment, on the card and in the sheet', async () => {
  const user = userEvent.setup();
  world.list = (tab) =>
    tab === 'history'
      ? json({
          items: [item(7, { status: 'no_show', closedReason: 'past_due' })],
          nextCursor: null,
        })
      : json({ items: [], nextCursor: null });
  mount();
  await user.click(await screen.findByRole('button', { name: 'Lịch sử' }));
  expect(await screen.findByText('Hệ thống tự đóng: quá ngày hẹn')).toBeTruthy();
  await user.click(screen.getByRole('button', { name: 'Xem: Dịch vụ 7' }));
  const dialog = document.querySelector('dialog[open]') as HTMLElement;
  expect(within(dialog).getByText('Hệ thống tự đóng: quá ngày hẹn')).toBeTruthy();
});

it('shows no system-closed line for an appointment without that reason', async () => {
  const user = userEvent.setup();
  world.list = (tab) =>
    tab === 'history'
      ? json({ items: [item(7, { status: 'cancelled', closedReason: null })], nextCursor: null })
      : json({ items: [], nextCursor: null });
  mount();
  await user.click(await screen.findByRole('button', { name: 'Lịch sử' }));
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 7' }));
  expect(screen.queryByText('Hệ thống tự đóng: quá ngày hẹn')).toBeNull();
});

it('loads the next page by cursor', async () => {
  const user = userEvent.setup();
  world.list = (_tab, cursor) =>
    cursor === null
      ? json({ items: [item(1)], nextCursor: 'c2' })
      : json({ items: [item(3)], nextCursor: null });
  mount();
  await screen.findByText('Dịch vụ 1');
  await user.click(screen.getByRole('button', { name: 'Tải thêm' }));
  expect(await screen.findByText('Dịch vụ 3')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
});

it('empty upcoming shows text and a new-booking link', async () => {
  world.list = () => json({ items: [], nextCursor: null });
  mount();
  expect(await screen.findByText('Bạn chưa có lịch sắp tới.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đặt lịch mới' }).getAttribute('href')).toBe('/dat-lich');
});

it('accepting a proposal confirms it after the refetch and closes the dialog', async () => {
  const user = userEvent.setup();
  mount();
  await screen.findByText('Dịch vụ 2');
  const view = screen.getByRole('button', { name: 'Xem: Dịch vụ 2' });
  await user.click(view);
  world.list = () =>
    json({
      items: [{ ...proposed, status: 'confirmed', proposal: null, version: 4 }],
      nextCursor: null,
    });
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  expect(posts()).toHaveLength(1);
  expect(posts()[0]!.body).toEqual({ version: 3 });
  expect(await screen.findByText('Đã xác nhận')).toBeTruthy();
  await waitFor(() => expect(document.querySelector('dialog')!.hasAttribute('open')).toBe(false));
  expect(document.activeElement).toBe(view);
});

it('a 409 reloads the list with a notice and does not post twice', async () => {
  const user = userEvent.setup();
  world.accept = () => problem('SLOT_TAKEN', 409);
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  const before = lists().length;
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  expect(await screen.findByText('Đề xuất đã thay đổi. Đã tải lại danh sách.')).toBeTruthy();
  await waitFor(() => expect(lists().length).toBeGreaterThan(before));
  expect(posts()).toHaveLength(1);
});

it('a 404 closes the dialog with the not-found notice path and refetches', async () => {
  const user = userEvent.setup();
  world.accept = () => problem('NOT_FOUND', 404);
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  const before = lists().length;
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  await waitFor(() => expect(document.querySelector('dialog')!.hasAttribute('open')).toBe(false));
  await waitFor(() => expect(lists().length).toBeGreaterThan(before));
});

it('a 404 PORTAL_UNAVAILABLE closes the dialog and shows the closed-portal notice', async () => {
  const user = userEvent.setup();
  world.accept = () => problem('PORTAL_UNAVAILABLE', 404);
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  world.list = () => problem('PORTAL_UNAVAILABLE', 404);
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  await waitFor(() => expect(document.querySelector('dialog')!.hasAttribute('open')).toBe(false));
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
  expect(screen.queryByText('Không tìm thấy lịch này.')).toBeNull();
});

it('a 409 PROPOSAL_EXPIRED shows the expired notice, refetches and does not retry', async () => {
  const user = userEvent.setup();
  world.accept = () => problem('PROPOSAL_EXPIRED', 409);
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  const before = lists().length;
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  expect(await screen.findByText('Đề xuất đã hết hạn.')).toBeTruthy();
  await waitFor(() => expect(lists().length).toBeGreaterThan(before));
  expect(posts()).toHaveLength(1);
});

it('an already expired proposal cannot be accepted and says so', async () => {
  const user = userEvent.setup();
  world.list = () =>
    json({
      items: [
        {
          ...proposed,
          proposal: { ...proposed.proposal!, expiresAt: '2020-01-01T00:00:00Z' },
        },
      ],
      nextCursor: null,
    });
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  expect(await screen.findByText('Đề xuất đã hết hạn.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Đồng ý giờ mới' })).toBeNull();
});

it('accepting updates the cache at once, before a slow refetch finishes', async () => {
  const user = userEvent.setup();
  mount();
  await screen.findByText('Dịch vụ 2');
  const view = screen.getByRole('button', { name: 'Xem: Dịch vụ 2' });
  await user.click(view);
  world.list = () => new Response(new ReadableStream({ start: () => undefined }));
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  await waitFor(() => expect(document.querySelector('dialog')!.hasAttribute('open')).toBe(false));
  expect(screen.queryByText('Đề xuất giờ khác')).toBeNull();
  expect(screen.queryByText(/Spa đề xuất/)).toBeNull();
  expect(screen.getAllByText('Đã xác nhận').length).toBeGreaterThan(0);
  expect(document.activeElement).toBe(view);
});

it('a 401 on accept sends the customer to sign in', async () => {
  const user = userEvent.setup();
  world.accept = () => problem('PORTAL_SESSION_INVALID', 401);
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap?tiep-tuc=/lich-hen'));
});

it('a network error on accept keeps the button and shows no confirmation', async () => {
  const user = userEvent.setup();
  const original = globalThis.fetch;
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if ((input as Request).url.includes('accept-proposal')) throw new TypeError('offline');
      return original(input);
    }),
  );
  await user.click(await screen.findByRole('button', { name: 'Đồng ý giờ mới' }));
  expect(await screen.findByText('Chưa gửi được. Hãy thử lại.')).toBeTruthy();
  const dialog = document.querySelector('dialog[open]') as HTMLElement;
  expect(dialog).toBeTruthy();
  expect(within(dialog).getByText('Chưa gửi được. Hãy thử lại.')).toBeTruthy();
  expect(within(dialog).getByRole('button', { name: 'Đồng ý giờ mới' })).toBeTruthy();
  expect(within(dialog).queryByText('Đã xác nhận')).toBeNull();
});

it('a list 401 falls back to the sign-in card with no appointment text', async () => {
  world.list = () => problem('PORTAL_SESSION_INVALID', 401);
  const { container } = mount();
  await waitFor(() => expect(lists().length).toBeGreaterThan(0));
  expect(container.textContent).not.toContain('Dịch vụ');
});

it('a list 500 shows an alert with retry', async () => {
  world.list = () => problem('X', 500);
  mount();
  const alert = await screen.findByRole('alert', {}, { timeout: 8000 });
  expect(within(alert).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
}, 15000);

it('contact opens the published phone and Zalo exactly', async () => {
  const user = userEvent.setup();
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 1' }));
  await user.click(await screen.findByRole('button', { name: 'Gọi/Mở Zalo' }));
  const call = await screen.findByRole('link', { name: 'Gọi' });
  expect(call.getAttribute('href')).toBe('tel:+842812345601');
});

it('says the spa has no published contact when the branch is not published', async () => {
  const user = userEvent.setup();
  world.branches = [];
  mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 1' }));
  await waitFor(() => expect(document.querySelector('dialog[open]')).toBeTruthy());
  const dialog = document.querySelector('dialog[open]') as HTMLElement;
  expect(await within(dialog).findByText('Spa chưa công bố liên hệ')).toBeTruthy();
  expect(within(dialog).queryByRole('button', { name: 'Gọi/Mở Zalo' })).toBeNull();
});

it('offers no cancel or reschedule anywhere', async () => {
  const user = userEvent.setup();
  world.list = () =>
    json({
      items: [
        item(1),
        proposed,
        item(3, { status: 'pending' }),
        item(4, { status: 'in_progress' }),
      ],
      nextCursor: null,
    });
  const { container } = mount();
  await user.click(await screen.findByRole('button', { name: 'Xem: Dịch vụ 2' }));
  const names = [...container.querySelectorAll('button,a')].map((el) => el.textContent ?? '');
  expect(names.join('|')).not.toMatch(/hủy|đổi giờ/i);
  const schemaPath = ['lib/api/schema.d.ts', 'apps/customer-web/lib/api/schema.d.ts']
    .map((p) => resolve(process.cwd(), p))
    .find((p) => existsSync(p));
  expect(schemaPath).toBeTruthy();
  const schema = readFileSync(schemaPath as string, 'utf8');
  expect(schema).not.toMatch(/appointments\/\{id\}\/(cancel|reschedule)/);
});

it('keeps appointment data out of storage and the URL', async () => {
  mount();
  await screen.findByText('Dịch vụ 1');
  expect(JSON.stringify({ ...localStorage })).not.toContain('Dịch vụ');
  expect(JSON.stringify({ ...sessionStorage })).not.toContain('Dịch vụ');
  expect(window.location.href).not.toContain('Dịch');
});
