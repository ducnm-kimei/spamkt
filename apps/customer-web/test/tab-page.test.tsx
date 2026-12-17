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
vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ replace: vi.fn() }),
  notFound,
}));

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

it('shows appointments to a signed-in customer on lich-hen', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL((input as Request).url).pathname;
      const ok = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (path.endsWith('/portal/me')) {
        return ok({ account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' }, customer: null });
      }
      if (path.endsWith('/portal/me/appointments')) return ok({ items: [], nextCursor: null });
      return ok({ branches: [] });
    }),
  );
  render(
    <PortalQueryProvider>
      {await TabPage({ params: Promise.resolve({ tab: 'lich-hen' }) })}
    </PortalQueryProvider>,
  );
  expect(await screen.findByText('Bạn chưa có lịch sắp tới.')).toBeTruthy();
});

it('shows the empty treatments text to a signed-in customer on lieu-trinh', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL((input as Request).url).pathname;
      const ok = (body: unknown) =>
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      if (path.endsWith('/portal/me')) {
        return ok({ account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' }, customer: null });
      }
      if (path.endsWith('/portal/me/packages')) {
        return ok({
          items: [],
          nextCursor: null,
          summary: { activeCount: 0, totalSessions: 0, usedSessions: 0 },
        });
      }
      return ok({ branches: [] });
    }),
  );
  render(
    <PortalQueryProvider>
      {await TabPage({ params: Promise.resolve({ tab: 'lieu-trinh' }) })}
    </PortalQueryProvider>,
  );
  expect(await screen.findByText(/Bạn chưa có liệu trình nào/)).toBeTruthy();
});
