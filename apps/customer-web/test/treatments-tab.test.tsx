// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TreatmentsTab } from '../components/treatments-tab';
import type { paths } from '../lib/api/schema';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({
  usePathname: () => '/lieu-trinh',
  useRouter: () => ({ replace: vi.fn() }),
}));

type ListBody =
  paths['/portal/me/packages']['get']['responses'][200]['content']['application/json'];
type Pkg = ListBody['items'][number];

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const problem = (code: string, status: number) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);

const pkg = (n: number, over: Partial<Pkg> = {}): Pkg => ({
  id: uid(n),
  title: `Gói ${n}`,
  displayStatus: 'active',
  branchName: null,
  expiresOn: null,
  daysLeft: null,
  nextSessionAt: null,
  totalSessions: 6,
  usedSessions: 4,
  remainingSessions: 2,
  items: [
    { id: uid(n + 500), serviceName: 'Chăm sóc da', sessionsIncluded: 6, used: 4, remaining: 2 },
  ],
  ...over,
});
const summary = { activeCount: 1, totalSessions: 6, usedSessions: 4 };

interface World {
  calls: { path: string; cursor: string | null }[];
  me: () => Response;
  list: (cursor: string | null) => Response;
}
let world: World;
const lists = () => world.calls.filter((c) => c.path === '/portal/me/packages');

beforeEach(() => {
  world = {
    calls: [],
    me: () =>
      json({ account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' }, customer: null }),
    list: () => json({ items: [pkg(1)], nextCursor: null, summary }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/api/, '');
      world.calls.push({ path, cursor: url.searchParams.get('cursor') });
      if (path === '/portal/public/home') return json({});
      if (path === '/portal/me') return world.me();
      if (path === '/portal/me/packages') return world.list(url.searchParams.get('cursor'));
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
      <TreatmentsTab />
    </PortalQueryProvider>,
  );

it('shows the guest card when me answers 401', async () => {
  world.me = () => problem('PORTAL_SESSION_INVALID', 401);
  mount();
  expect(await screen.findByRole('link', { name: 'Đăng nhập' })).toBeTruthy();
  expect(lists()).toHaveLength(0);
});

it('does not list packages when me answers 404 PORTAL_UNAVAILABLE', async () => {
  world.me = () => problem('PORTAL_UNAVAILABLE', 404);
  mount();
  await waitFor(() => expect(world.calls.some((c) => c.path === '/portal/me')).toBe(true));
  await new Promise((r) => setTimeout(r, 20));
  expect(lists()).toHaveLength(0);
});

it('shows a loading status first', () => {
  mount();
  expect(screen.getByRole('status', { name: 'Đang tải liệu trình' })).toBeTruthy();
});

it('shows a badge and a detail link for each status', async () => {
  world.list = () =>
    json({
      items: [
        pkg(1),
        pkg(2, { displayStatus: 'near_empty' }),
        pkg(3, { displayStatus: 'completed' }),
        pkg(4, { displayStatus: 'expired' }),
      ],
      nextCursor: null,
      summary,
    });
  mount();
  for (const [n, label] of [
    [1, 'Đang dùng'],
    [2, 'Sắp hết'],
    [3, 'Xong'],
    [4, 'Hết hạn'],
  ] as const) {
    const badge = await screen.findByText(label);
    expect(badge.closest('a')?.getAttribute('href')).toBe(`/lieu-trinh/${uid(n)}`);
  }
});

it('shows progress, expiry and next session', async () => {
  world.list = () =>
    json({
      items: [
        pkg(1, {
          title: 'Liệu trình trị mụn',
          totalSessions: 10,
          usedSessions: 6,
          expiresOn: '2027-03-31',
          nextSessionAt: '2026-12-19T17:30:00Z',
        }),
      ],
      nextCursor: null,
      summary,
    });
  mount();
  expect(await screen.findByText('Chăm sóc da 4/6')).toBeTruthy();
  expect(screen.getByText('6/10 buổi')).toBeTruthy();
  expect(
    screen.getByRole('progressbar', {
      name: 'Tiến độ Liệu trình trị mụn: đã làm 6 trên 10 buổi',
    }),
  ).toBeTruthy();
  expect(screen.getByText('Hạn 31/03/2027 · Buổi tới 20/12')).toBeTruthy();
});

it('omits the meta line when there is no expiry and no next session', async () => {
  mount();
  await screen.findByText('Gói 1');
  expect(screen.queryByText(/Hạn|Buổi tới/)).toBeNull();
});

it('never renders price or note fields', async () => {
  world.list = () =>
    json({
      items: [{ ...pkg(1), referencePriceVnd: 987654, internalNote: 'ghi chú nội bộ' }],
      nextCursor: null,
      summary,
    });
  const { container } = mount();
  await screen.findByText('Gói 1');
  expect(container.textContent).not.toContain('987654');
  expect(container.textContent).not.toContain('ghi chú nội bộ');
});

it('shows the summary numbers', async () => {
  world.list = () =>
    json({
      items: [pkg(1)],
      nextCursor: null,
      summary: { activeCount: 2, totalSessions: 15, usedSessions: 6 },
    });
  mount();
  const region = await screen.findByRole('region', { name: 'Tổng quan liệu trình' });
  const value = (label: string) =>
    within(region).getByText(label).parentElement?.querySelector('dd')?.textContent;
  expect(value('Gói đang dùng')).toBe('2');
  expect(value('Đã làm')).toBe('6');
  expect(value('Còn lại')).toBe('9');
});

it('shows only the empty text for an empty list', async () => {
  world.list = () =>
    json({
      items: [],
      nextCursor: null,
      summary: { activeCount: 0, totalSessions: 0, usedSessions: 0 },
    });
  const { container } = mount();
  expect(await screen.findByText(/Bạn chưa có liệu trình nào/)).toBeTruthy();
  expect(screen.queryByRole('region', { name: 'Tổng quan liệu trình' })).toBeNull();
  expect(container.textContent).not.toMatch(/\d/);
});

it('loads the next page and keeps the first summary', async () => {
  world.list = (cursor) =>
    cursor === null
      ? json({ items: [pkg(1)], nextCursor: 'c2', summary })
      : json({
          items: [pkg(2)],
          nextCursor: null,
          summary: { activeCount: 9, totalSessions: 99, usedSessions: 99 },
        });
  mount();
  await screen.findByText('Gói 1');
  await userEvent.click(screen.getByRole('button', { name: 'Xem thêm' }));
  expect(await screen.findByText('Gói 2')).toBeTruthy();
  expect(screen.getByText('Gói 1')).toBeTruthy();
  expect(lists()[1]?.cursor).toBe('c2');
  const region = screen.getByRole('region', { name: 'Tổng quan liệu trình' });
  expect(within(region).queryByText('99')).toBeNull();
});

it('falls back to the guest card when the list answers 401', async () => {
  world.list = () => problem('PORTAL_SESSION_INVALID', 401);
  world.me = vi
    .fn()
    .mockReturnValueOnce(
      json({ account: { phoneMasked: 'x', termsVersion: 'v1' }, customer: null }),
    )
    .mockImplementation(() => problem('PORTAL_SESSION_INVALID', 401));
  mount();
  expect(await screen.findByRole('link', { name: 'Đăng nhập' })).toBeTruthy();
});

it('shows the unavailable notice when the list answers 404 PORTAL_UNAVAILABLE', async () => {
  world.list = () => problem('PORTAL_UNAVAILABLE', 404);
  mount();
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
});

it('shows an alert and retries on a 500', async () => {
  world.list = () => problem('INTERNAL', 500);
  mount();
  const alert = await screen.findByRole('alert', {}, { timeout: 8000 });
  const before = lists().length;
  world.list = () => json({ items: [pkg(1)], nextCursor: null, summary });
  await userEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
  expect(await screen.findByText('Gói 1', {}, { timeout: 8000 })).toBeTruthy();
  expect(lists().length).toBeGreaterThan(before);
}, 15000);

it('shows a time package without a progress bar or a session total (S31-03)', async () => {
  world.list = () =>
    json({
      items: [
        pkg(1, {
          title: 'Gói 30 ngày',
          totalSessions: null,
          usedSessions: 7,
          remainingSessions: null,
          items: [
            {
              id: uid(501),
              serviceName: 'Chăm sóc da',
              sessionsIncluded: null,
              used: 7,
              remaining: null,
            },
          ],
        }),
      ],
      nextCursor: null,
      summary: { activeCount: 1, totalSessions: 0, usedSessions: 0 },
    });
  mount();
  expect(await screen.findByText('Đã làm 7 buổi · Không giới hạn')).toBeTruthy();
  expect(screen.getByText('Chăm sóc da: 7 buổi')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
});

it('shows the days-left badge next to the status badge and keeps the expiry line (S31-06)', async () => {
  world.list = () =>
    json({
      items: [pkg(1, { displayStatus: 'near_empty', expiresOn: '2027-03-31', daysLeft: 3 })],
      nextCursor: null,
      summary,
    });
  mount();
  const link = await screen.findByRole('link', { name: 'Gói 1 Sắp hết Còn 3 ngày' });
  expect(within(link).getByText('Sắp hết')).toBeTruthy();
  expect(within(link).getByText('Còn 3 ngày')).toBeTruthy();
  expect(within(link).getByText('Hạn 31/03/2027')).toBeTruthy();
});

it('says the package expires today at zero days left (S31-06)', async () => {
  world.list = () =>
    json({
      items: [pkg(1, { expiresOn: '2027-03-31', daysLeft: 0 })],
      nextCursor: null,
      summary,
    });
  mount();
  expect(await screen.findByText('Hết hạn hôm nay')).toBeTruthy();
});

it('shows no expiry badge without days left (S31-06)', async () => {
  world.list = () =>
    json({
      items: [pkg(1, { expiresOn: '2027-03-31', daysLeft: null })],
      nextCursor: null,
      summary,
    });
  mount();
  expect(await screen.findByRole('link', { name: 'Gói 1 Đang dùng' })).toBeTruthy();
  expect(screen.queryByText(/Còn \d+ ngày|Hết hạn hôm nay/)).toBeNull();
});
