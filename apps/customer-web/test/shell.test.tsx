// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { PortalQueryProvider } from '../lib/portal/public';
import { CustomerShell, UnavailableNotice } from '../components/customer-shell';
import { activeTab } from '../lib/tabs';

let pathname = '/';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

const homeBody = (features?: unknown) => ({
  spa: {
    displayName: 'Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: true,
    termsVersion: null,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  serviceGroups: [],
  ...(features === undefined ? {} : { features }),
});
const stubHome = (features?: unknown) =>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(JSON.stringify(homeBody(features)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
    ),
  );
const withProvider = (node: ReactNode) => <PortalQueryProvider>{node}</PortalQueryProvider>;

afterEach(() => {
  vi.unstubAllGlobals();
  cleanup();
  pathname = '/';
});

it.each([
  ['/', 'home'],
  ['/lieu-trinh', 'treatments'],
  ['/lieu-trinh/0199f000-0000-7000-8000-00000000d101', 'treatments'],
  ['/lich-hen', 'appointments'],
  ['/lich-hen/abc', 'appointments'],
  ['/tai-khoan', 'account'],
  ['/lich-hen-x', undefined],
  ['/khong-co', undefined],
] as const)('matches the active tab for %s at a segment boundary', (path, expected) => {
  expect(activeTab(path)).toBe(expected);
});

it('shows exactly four labeled links with only home current', () => {
  stubHome({ phase2: false });
  render(
    withProvider(
      <CustomerShell title="Trang chủ">
        <UnavailableNotice />
      </CustomerShell>,
    ),
  );
  const nav = screen.getByRole('navigation', { name: 'Điều hướng chính' });
  const links = within(nav).getAllByRole('link');
  expect(links.map((link) => link.textContent)).toEqual([
    'Trang chủ',
    'Liệu trình',
    'Lịch hẹn',
    'Tài khoản',
  ]);
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/',
    '/lieu-trinh',
    '/lich-hen',
    '/tai-khoan',
  ]);
  expect(links.filter((link) => link.getAttribute('aria-current') === 'page')).toEqual([links[0]]);
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trang chủ');
  expect(screen.getByRole('main').id).toBe('noi-dung');
  expect(screen.getByRole('status').textContent).toContain('App của spa chưa mở.');
});

it('marks appointments current on deep links and no tab on unknown paths', () => {
  stubHome({ phase2: false });
  pathname = '/lich-hen/abc';
  const view = render(withProvider(<CustomerShell title="Lịch hẹn">Nội dung</CustomerShell>));
  expect(screen.getByRole('link', { name: 'Lịch hẹn' }).getAttribute('aria-current')).toBe('page');
  expect(view.container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  pathname = '/khong-co';
  view.rerender(withProvider(<CustomerShell title="Không tìm thấy trang">Nội dung</CustomerShell>));
  expect(view.container.querySelector('[aria-current]')).toBeNull();
});

it('hides decorative icons and keeps the first tab keyboard reachable', async () => {
  stubHome({ phase2: false });
  const user = userEvent.setup();
  const { container } = render(
    withProvider(<CustomerShell title="Trang chủ">Nội dung</CustomerShell>),
  );
  expect(container.textContent).not.toMatch(/Tin nhắn|Đơn hàng/);
  const icons = container.querySelectorAll('svg');
  expect(icons).toHaveLength(4);
  for (const icon of icons) expect(icon.getAttribute('aria-hidden')).toBe('true');
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Trang chủ' }));
});

it('swaps appointments for orders when the flag is on', async () => {
  stubHome({ phase2: true });
  render(withProvider(<CustomerShell title="Trang chủ">Nội dung</CustomerShell>));
  await screen.findByRole('link', { name: 'Đơn hàng' });
  const links = within(screen.getByRole('navigation', { name: 'Điều hướng chính' })).getAllByRole(
    'link',
  );
  expect(links.map((link) => link.textContent)).toEqual([
    'Trang chủ',
    'Liệu trình',
    'Đơn hàng',
    'Tài khoản',
  ]);
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    '/',
    '/lieu-trinh',
    '/don-hang',
    '/tai-khoan',
  ]);
  expect(screen.queryByRole('link', { name: 'Lịch hẹn' })).toBeNull();
});

it('marks orders current and no tab on appointments paths when the flag is on', async () => {
  stubHome({ phase2: true });
  pathname = '/don-hang';
  const view = render(withProvider(<CustomerShell title="Đơn hàng">Nội dung</CustomerShell>));
  const orders = await screen.findByRole('link', { name: 'Đơn hàng' });
  expect(orders.getAttribute('aria-current')).toBe('page');
  pathname = '/lich-hen/abc';
  view.rerender(withProvider(<CustomerShell title="Lịch hẹn">Nội dung</CustomerShell>));
  expect(view.container.querySelector('[aria-current]')).toBeNull();
});

it('fails closed to appointments when the flag is missing, unreadable or pending', async () => {
  stubHome();
  const missing = render(withProvider(<CustomerShell title="Trang chủ">Nội dung</CustomerShell>));
  await screen.findByRole('link', { name: 'Lịch hẹn' });
  expect(screen.queryByRole('link', { name: 'Đơn hàng' })).toBeNull();
  missing.unmount();

  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => {})),
  );
  render(withProvider(<CustomerShell title="Trang chủ">Nội dung</CustomerShell>));
  expect(screen.getByRole('link', { name: 'Lịch hẹn' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: 'Đơn hàng' })).toBeNull();
});
