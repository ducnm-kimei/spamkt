// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AuthPage from '../app/dang-nhap/page';
import { PortalQueryProvider } from '../lib/portal/public';

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => '/dang-nhap',
  useSearchParams: () => new URLSearchParams(window.location.search),
}));

const home = {
  spa: {
    displayName: 'Lavender Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: false,
    logoUrl: null,
    coverUrl: null,
    termsVersion: 'draft-1',
  },
  branches: [],
  serviceGroups: [],
};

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
      instance: '/portal/me',
      requestId: 'test-1',
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  );

function stubFetch(handler: (url: URL) => Response | Promise<Response>) {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    urls.push(url.pathname);
    return handler(url);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { fetchMock, urls };
}

const renderPage = () =>
  render(
    <PortalQueryProvider>
      <AuthPage />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
  replace.mockReset();
});

describe('dang-nhap page', () => {
  it('shows the unavailable notice and no inputs when the portal is closed', async () => {
    const { fetchMock, urls } = stubFetch((url) => {
      if (url.pathname === '/api/portal/public/home') {
        return problemResponse('PORTAL_UNAVAILABLE', 404);
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    const { container } = renderPage();
    expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Đăng nhập');
    expect(container.querySelectorAll('input')).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(urls).not.toContain('/api/portal/me');
  });

  it('redirects home when /portal/me answers 200', async () => {
    stubFetch((url) => {
      if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
      if (url.pathname === '/api/portal/me') {
        return jsonResponse({
          account: { phoneMasked: '090***4567', termsVersion: '2026-10-17' },
          customer: { displayName: 'An' },
        });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
  });

  it.each([
    ['/dang-nhap?tiep-tuc=/lich-hen', '/lich-hen'],
    ['/dang-nhap?tiep-tuc=//evil.example', '/'],
    ['/dang-nhap?tiep-tuc=/unknown', '/'],
  ])('redirects to the safe return path on login success: %s', async (path, expected) => {
    window.history.replaceState(null, '', path);
    stubFetch((url) => {
      if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
      if (url.pathname === '/api/portal/me') {
        return problemResponse('PORTAL_SESSION_INVALID', 401);
      }
      if (url.pathname === '/api/portal/auth/login') return new Response(null, { status: 204 });
      throw new Error(`unexpected request ${url.pathname}`);
    });
    renderPage();
    const user = userEvent.setup();
    await screen.findByLabelText('Số điện thoại');
    await user.type(screen.getByLabelText('Số điện thoại'), '0901234567');
    await user.type(screen.getByLabelText('Mật khẩu'), 'Secret12345');
    await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(expected));
  });

  it('redirects to the safe return path when bounced from /portal/me', async () => {
    window.history.replaceState(null, '', '/dang-nhap?tiep-tuc=/lich-hen');
    stubFetch((url) => {
      if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
      if (url.pathname === '/api/portal/me') {
        return jsonResponse({
          account: { phoneMasked: '090***4567', termsVersion: 'draft-1' },
          customer: { displayName: 'An' },
        });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/lich-hen'));
  });

  it('redirects home when bounced and the return path is unsafe', async () => {
    window.history.replaceState(null, '', '/dang-nhap?tiep-tuc=/a/..//evil');
    stubFetch((url) => {
      if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
      if (url.pathname === '/api/portal/me') {
        return jsonResponse({
          account: { phoneMasked: '090***4567', termsVersion: 'draft-1' },
          customer: { displayName: 'An' },
        });
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    renderPage();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
  });

  it('shows the login form when /portal/me answers 401 PORTAL_SESSION_INVALID', async () => {
    stubFetch((url) => {
      if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
      if (url.pathname === '/api/portal/me') {
        return problemResponse('PORTAL_SESSION_INVALID', 401);
      }
      throw new Error(`unexpected request ${url.pathname}`);
    });
    renderPage();
    expect(await screen.findByLabelText('Số điện thoại')).toBeTruthy();
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đăng nhập' })).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });
});
