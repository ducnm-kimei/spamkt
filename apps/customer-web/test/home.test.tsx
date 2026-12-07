// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Home from '../app/page';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it('shows the Vietnamese home heading and unavailable status', () => {
  render(Home());
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trang chủ');
  const status = within(screen.getByRole('status'));
  expect(status.getByText('App của spa chưa mở.')).toBeTruthy();
  expect(status.getByText('Vui lòng liên hệ trực tiếp spa.')).toBeTruthy();
  expect(screen.getByRole('main').id).toBe('noi-dung');
});

it('ignores tenant selectors in URL and page props', () => {
  const first = render(Reflect.apply(Home, undefined, [{}]));
  const html = first.container.innerHTML;
  first.unmount();
  window.history.replaceState(null, '', '/khach/?spaId=x&tenantId=y');
  const second = render(
    Reflect.apply(Home, undefined, [
      { searchParams: Promise.resolve({ spaId: 'x', tenantId: 'y' }) },
    ]),
  );
  expect(second.container.innerHTML).toBe(html);
});

it('shows no numbers, sign-in link, or buttons', () => {
  const { container } = render(Home());
  expect(container.textContent).not.toMatch(/\d/);
  expect(container.querySelector('a[href*="dang-nhap"]')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});
