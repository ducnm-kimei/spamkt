// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import TermsPage from '../app/dieu-khoan/page';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/dieu-khoan' }));

const homeFor = (termsVersion: string | null) => ({
  spa: {
    displayName: 'Lavender Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: false,
    logoUrl: null,
    coverUrl: null,
    termsVersion,
  },
  branches: [],
  serviceGroups: [],
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const problemResponse = (code: string, status: number) =>
  new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'Error',
      status,
      code,
      instance: '/portal/public/home',
      requestId: 'test-1',
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );

function stubFetch(handler: (url: URL) => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = input instanceof Request ? input : new Request(input, init);
      return handler(new URL(request.url));
    }),
  );
}

const renderPage = () =>
  render(
    <PortalQueryProvider>
      <TermsPage />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('dieu-khoan page', () => {
  it('shows the draft banner, spa name and nine clauses for draft-1', async () => {
    stubFetch((url) =>
      url.pathname === '/api/portal/public/home'
        ? jsonResponse(homeFor('draft-1'))
        : problemResponse('NOT_FOUND', 404),
    );
    renderPage();
    expect(
      await screen.findByText('Bản nháp, chưa được duyệt. Chưa dùng cho spa thật.'),
    ).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Điều khoản sử dụng');
    expect(screen.getByText('Phiên bản draft-1')).toBeTruthy();
    await screen.findByText('Lavender Spa', { selector: 'h2' });
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(9);
    expect(items[0]?.textContent).toContain('Ai xử lý dữ liệu.');
    expect(items[0]?.textContent).toContain('Lavender Spa');
    expect(screen.queryByText(/\[Tên spa\]/)).toBeNull();
  });

  it('shows the official current terms without the draft banner', async () => {
    stubFetch((url) =>
      url.pathname === '/api/portal/public/home'
        ? jsonResponse(homeFor('2026-12-19'))
        : problemResponse('NOT_FOUND', 404),
    );
    renderPage();
    expect(await screen.findByText('Phiên bản 2026-12-19')).toBeTruthy();
    expect(
      screen.queryByText('Bản nháp, chưa được duyệt. Chưa dùng cho spa thật.'),
    ).toBeNull();
    const items = screen.getAllByRole('listitem');
    expect(items).toHaveLength(18);
    expect(items[0]?.textContent).toContain('Chấp nhận điều khoản.');
    expect(items[0]?.textContent).toContain('Lavender Spa');
  });

  it('shows the unavailable text when the spa has no published terms', async () => {
    stubFetch((url) =>
      url.pathname === '/api/portal/public/home'
        ? jsonResponse(homeFor(null))
        : problemResponse('NOT_FOUND', 404),
    );
    renderPage();
    expect(await screen.findByText('Điều khoản chưa sẵn sàng.')).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });

  it('shows the unavailable notice when the portal is closed', async () => {
    stubFetch(() => problemResponse('PORTAL_UNAVAILABLE', 404));
    renderPage();
    expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
    expect(screen.queryAllByRole('listitem')).toHaveLength(0);
  });
});
