// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { CustomerShell, UnavailableNotice } from '../components/customer-shell';
import { activeTab } from '../lib/tabs';

let pathname = '/';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

afterEach(() => {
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
  render(
    <CustomerShell title="Trang chủ">
      <UnavailableNotice />
    </CustomerShell>,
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
  pathname = '/lich-hen/abc';
  const view = render(<CustomerShell title="Lịch hẹn">Nội dung</CustomerShell>);
  expect(screen.getByRole('link', { name: 'Lịch hẹn' }).getAttribute('aria-current')).toBe('page');
  expect(view.container.querySelectorAll('[aria-current="page"]')).toHaveLength(1);
  pathname = '/khong-co';
  view.rerender(<CustomerShell title="Không tìm thấy trang">Nội dung</CustomerShell>);
  expect(view.container.querySelector('[aria-current]')).toBeNull();
});

it('hides decorative icons and keeps the first tab keyboard reachable', async () => {
  const user = userEvent.setup();
  const { container } = render(<CustomerShell title="Trang chủ">Nội dung</CustomerShell>);
  expect(container.textContent).not.toMatch(/Tin nhắn|Đơn hàng/);
  const icons = container.querySelectorAll('svg');
  expect(icons).toHaveLength(4);
  for (const icon of icons) expect(icon.getAttribute('aria-hidden')).toBe('true');
  await user.tab();
  expect(document.activeElement).toBe(screen.getByRole('link', { name: 'Trang chủ' }));
});
