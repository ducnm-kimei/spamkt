// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import TabPage, { dynamicParams, generateStaticParams } from '../app/[tab]/page';
import { PortalQueryProvider } from '../lib/portal/public';

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/', notFound }));

const unavailable = () =>
  new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'Error',
      status: 404,
      code: 'PORTAL_UNAVAILABLE',
      instance: '/portal/public/home',
      requestId: 't',
    }),
    { status: 404, headers: { 'content-type': 'application/json' } },
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  notFound.mockClear();
});

it('generates only the three known tab segments', () => {
  expect(dynamicParams).toBe(false);
  expect(generateStaticParams()).toEqual([
    { tab: 'lieu-trinh' },
    { tab: 'lich-hen' },
    { tab: 'tai-khoan' },
  ]);
});

it.each([
  ['lieu-trinh', 'Liệu trình'],
  ['lich-hen', 'Lịch hẹn'],
  ['tai-khoan', 'Tài khoản'],
])('renders the unavailable shell for %s when the portal is closed', async (tab, title) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => unavailable()),
  );
  const { container } = render(
    <PortalQueryProvider>
      {await TabPage({ params: Promise.resolve({ tab }) })}
    </PortalQueryProvider>,
  );
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe(title);
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
  expect(screen.getByRole('status').textContent).toContain('App của spa chưa mở.');
  expect(screen.queryByRole('button')).toBeNull();
  expect(container.textContent).not.toMatch(/\d|Đăng nhập/);
});

it('rejects an unsupported tab with notFound', async () => {
  await expect(TabPage({ params: Promise.resolve({ tab: 'tin-nhan' }) })).rejects.toThrow(
    'NEXT_NOT_FOUND',
  );
  expect(notFound).toHaveBeenCalledOnce();
});
