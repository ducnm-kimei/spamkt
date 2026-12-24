// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import NotFound from '../app/not-found';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/khong-co' }));
beforeEach(() => {
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } }),
    ),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('shows a Vietnamese not-found page with a link home and no requested path', () => {
  const { container } = render(
    <PortalQueryProvider>
      <NotFound />
    </PortalQueryProvider>,
  );
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Không tìm thấy trang');
  expect(screen.getByText('Trang bạn mở không có hoặc đã đổi.')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về Trang chủ' }).getAttribute('href')).toBe('/');
  expect(container.textContent).not.toContain('khong-co');
});
