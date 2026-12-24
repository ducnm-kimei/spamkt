// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { GuestTab } from '../components/guest-tab';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/lich-hen' }));

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const home = {
  spa: {
    displayName: 'Lavender Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: false,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  serviceGroups: [],
};

function stubFetch(handler: () => Response | Promise<Response>) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => handler()),
  );
}

const renderTab = (tab: 'lieu-trinh' | 'lich-hen' | 'tai-khoan' | 'don-hang') =>
  render(
    <PortalQueryProvider>
      <GuestTab tab={tab} />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ['lieu-trinh', 'Liệu trình của tôi'],
  ['lich-hen', 'Lịch hẹn của tôi'],
  ['tai-khoan', 'Tài khoản'],
  ['don-hang', 'Đơn hàng của tôi'],
] as const)('%s asks to sign in with one sign-in link', async (tab, title) => {
  stubFetch(() => jsonResponse(home));
  renderTab(tab);
  const heading = await screen.findByRole('heading', { level: 2, name: title });
  const card = heading.closest('section');
  expect(card).not.toBeNull();
  expect(screen.getByRole('region', { name: title })).toBe(card);
  expect(card!.textContent).toContain(
    'Đăng nhập để xem liệu trình, lịch hẹn và tài khoản của bạn.',
  );
  const links = within(card!).getAllByRole('link');
  expect(links).toHaveLength(1);
  expect(links[0]!.textContent).toBe('Đăng nhập');
  expect(links[0]!.getAttribute('href')).toMatch(new RegExp(`/dang-nhap\\?tiep-tuc=/${tab}$`));
  expect(within(card!).queryAllByRole('button')).toHaveLength(0);
  expect(card!.textContent).not.toMatch(/\d/);
});

it('says the app is not open when the portal is unavailable', async () => {
  stubFetch(() =>
    jsonResponse(
      {
        type: 'about:blank',
        title: 'Error',
        status: 404,
        code: 'PORTAL_UNAVAILABLE',
        instance: '/x',
        requestId: 't',
      },
      404,
    ),
  );
  renderTab('lich-hen');
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
  expect(screen.queryByText(/Đăng nhập/)).toBeNull();
});

it('offers a retry when the network fails', async () => {
  stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
  renderTab('tai-khoan');
  expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('shows a number-free skeleton while pending', () => {
  stubFetch(() => new Promise<Response>(() => undefined));
  renderTab('lieu-trinh');
  expect(screen.getByRole('status').textContent).not.toMatch(/\d/);
  expect(screen.queryByText(/Đăng nhập/)).toBeNull();
});
