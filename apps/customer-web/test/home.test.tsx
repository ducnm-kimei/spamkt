// @vitest-environment jsdom
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import Home from '../app/page';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

const stubUnavailable = () =>
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            type: 'about:blank',
            title: 'Not Found',
            status: 404,
            code: 'PORTAL_UNAVAILABLE',
            instance: '/portal/public/home',
            requestId: 'test-1',
          }),
          { status: 404, headers: { 'content-type': 'application/problem+json' } },
        ),
    ),
  );

const renderHome = () =>
  render(
    <PortalQueryProvider>
      <Home />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

it('shows the Vietnamese home heading and unavailable status', async () => {
  stubUnavailable();
  renderHome();
  await screen.findByText('App của spa chưa mở.');
  const status = screen.getByRole('status');
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trang chủ');
  expect(within(status).getByText('App của spa chưa mở.')).toBeTruthy();
  expect(within(status).getByText('Vui lòng liên hệ trực tiếp spa.')).toBeTruthy();
  expect(screen.getByRole('main').id).toBe('noi-dung');
});

it('ignores tenant selectors in URL and page props', async () => {
  stubUnavailable();
  const first = renderHome();
  await screen.findByText('App của spa chưa mở.');
  const html = first.container.innerHTML;
  first.unmount();
  window.history.replaceState(null, '', '/khach/?spaId=x&tenantId=y');
  const withHints = Reflect.apply(Home, undefined, [
    { searchParams: Promise.resolve({ spaId: 'x', tenantId: 'y' }) },
  ]);
  const second = render(<PortalQueryProvider>{withHints}</PortalQueryProvider>);
  await screen.findByText('App của spa chưa mở.');
  expect(second.container.innerHTML).toBe(html);
});

it('shows no numbers, sign-in link, or buttons', async () => {
  stubUnavailable();
  const { container } = renderHome();
  await screen.findByText('App của spa chưa mở.');
  expect(container.textContent).not.toMatch(/\d/);
  expect(container.querySelector('a[href*="dang-nhap"]')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});
