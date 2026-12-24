// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { AccountTab } from '../components/account-tab';
import { CONSENTS_KEY } from '../lib/portal/clinical';
import { ME_KEY } from '../lib/portal/booking';
import { PortalQueryProvider, createPortalQueryClient } from '../lib/portal/public';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

const problem = (status: number, code: string) =>
  new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'E',
      status,
      code,
      instance: '/x',
      requestId: 't',
    }),
    { status, headers: { 'content-type': 'application/json' } },
  );
const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
beforeEach(() => {
  replace.mockReset();
  vi.stubGlobal('Notification', { permission: 'default', requestPermission: vi.fn() });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubFetch(
  me: () => Response,
  home: () => Response = () => problem(404, 'PORTAL_UNAVAILABLE'),
) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request | string) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/portal/public/home')) return home();
      if (url.includes('/portal/me/push-subscriptions'))
        return json({ subscribed: false, vapidPublicKey: null });
      if (url.includes('/portal/me/consents'))
        return json({
          portalClinicalView: null,
          clinicalDataGranted: true,
          clinicalViewAllowed: false,
          currentTextVersion: 'system-v1',
        });
      if (url.includes('/portal/me')) return me();
      return problem(404, 'PORTAL_UNAVAILABLE');
    }),
  );
}
const renderTab = () =>
  render(
    <PortalQueryProvider>
      <AccountTab />
    </PortalQueryProvider>,
  );

it('shows the name, the masked phone and the notification card when signed in', async () => {
  stubFetch(() =>
    json({ account: { phoneMasked: '09xx xxx 123' }, customer: { displayName: 'Lan' } }),
  );
  renderTab();
  expect(await screen.findByText('Lan')).toBeTruthy();
  expect(screen.getByText('09xx xxx 123')).toBeTruthy();
  expect(await screen.findByText('Thông báo lịch hẹn')).toBeTruthy();
});

it('shows the skin data consent row when signed in, not for guests', async () => {
  stubFetch(() =>
    json({ account: { phoneMasked: '09xx xxx 123' }, customer: { displayName: 'Lan' } }),
  );
  renderTab();
  expect(await screen.findByText('Xem dữ liệu da')).toBeTruthy();
  cleanup();
  stubFetch(
    () => problem(401, 'PORTAL_SESSION_INVALID'),
    () => json({}),
  );
  renderTab();
  expect(await screen.findByText('Đăng nhập')).toBeTruthy();
  expect(screen.queryByText('Xem dữ liệu da')).toBeNull();
});

it('shows the guest card on 401, no notification card', async () => {
  stubFetch(
    () => problem(401, 'PORTAL_SESSION_INVALID'),
    () => json({}),
  );
  renderTab();
  expect(await screen.findByText('Đăng nhập')).toBeTruthy();
  expect(screen.queryByText('Thông báo lịch hẹn')).toBeNull();
});

it('shows the closed notice on 404 PORTAL_UNAVAILABLE', async () => {
  stubFetch(() => problem(404, 'PORTAL_UNAVAILABLE'));
  renderTab();
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
  expect(screen.queryByText('Thông báo lịch hẹn')).toBeNull();
});

it('shows an alert with a retry button on a server error', async () => {
  stubFetch(() => problem(500, 'INTERNAL'));
  renderTab();
  expect(await screen.findByRole('alert', undefined, { timeout: 8000 })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
}, 15000);

const signedIn = () =>
  json({ account: { phoneMasked: '09xx xxx 123' }, customer: { displayName: 'Lan' } });

it('shows the masked phone only, the form, the note and the logout button; no delete control', async () => {
  stubFetch(signedIn);
  renderTab();
  await screen.findByText('09xx xxx 123');
  expect(document.body.textContent).not.toMatch(/\d{9}/);
  expect(await screen.findByRole('heading', { name: 'Đổi mật khẩu' })).toBeTruthy();
  expect(screen.getByText('Muốn sửa thông tin hoặc xóa tài khoản, hãy nhờ spa.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Đăng xuất' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: /xóa tài khoản|delete/i })).toBeNull();
});

it('shows the contact row only with a contactable branch', async () => {
  const branch = { id: '00000000-0000-7000-8000-000000000001', name: 'Q1', address: null };
  const withBranches = (branches: unknown[]) =>
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: Request | string) => {
        const url = typeof input === 'string' ? input : input.url;
        if (url.includes('/portal/public/branches')) return json({ branches });
        if (url.includes('/portal/me/push-subscriptions'))
          return json({ subscribed: false, vapidPublicKey: null });
        if (url.includes('/portal/me/consents'))
          return json({
            portalClinicalView: null,
            clinicalDataGranted: true,
            clinicalViewAllowed: false,
            currentTextVersion: 'system-v1',
          });
        if (url.endsWith('/portal/me')) return signedIn();
        return problem(404, 'PORTAL_UNAVAILABLE');
      }),
    );
  withBranches([{ ...branch, publicPhoneE164: '+84901234567', zaloUrl: null }]);
  renderTab();
  expect(await screen.findByRole('button', { name: 'Liên hệ spa' })).toBeTruthy();
  cleanup();
  withBranches([{ ...branch, publicPhoneE164: null, zaloUrl: null }]);
  renderTab();
  await screen.findByText('09xx xxx 123');
  expect(screen.queryByRole('button', { name: 'Liên hệ spa' })).toBeNull();
});

function renderWithClient() {
  const client = createPortalQueryClient();
  client.setQueryData(CONSENTS_KEY, { stale: true });
  render(
    <QueryClientProvider client={client}>
      <AccountTab />
    </QueryClientProvider>,
  );
  return client;
}
function stubLogout(logout: () => Response, order: string[] = []) {
  const base = vi.fn(async (input: Request | string, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input.url;
    const method = typeof input === 'string' ? (init?.method ?? 'GET') : input.method;
    if (url.includes('/portal/auth/logout') && method === 'POST') {
      order.push('logout');
      return logout();
    }
    if (url.includes('/portal/public/home')) return problem(404, 'PORTAL_UNAVAILABLE');
    if (url.includes('/portal/me/push-subscriptions'))
      return json({ subscribed: false, vapidPublicKey: null });
    if (url.includes('/portal/me/consents'))
      return json({
        portalClinicalView: null,
        clinicalDataGranted: true,
        clinicalViewAllowed: false,
        currentTextVersion: 'system-v1',
      });
    if (url.endsWith('/portal/me')) return signedIn();
    return problem(404, 'PORTAL_UNAVAILABLE');
  });
  vi.stubGlobal('fetch', base);
  return base;
}

it('logout posts, clears the consent and me caches, then redirects to login', async () => {
  const order: string[] = [];
  stubLogout(() => new Response(null, { status: 204 }), order);
  replace.mockImplementation(() => order.push('replace'));
  const client = renderWithClient();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Đăng xuất' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
  expect(order).toEqual(['logout', 'replace']);
  expect(client.getQueryData(CONSENTS_KEY)).toBeUndefined();
  expect(client.getQueryData(ME_KEY)).toBeUndefined();
});

it('logout still redirects on 401', async () => {
  stubLogout(() => problem(401, 'PORTAL_SESSION_INVALID'));
  renderWithClient();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Đăng xuất' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
});

it('a failed logout shows the alert and does not redirect', async () => {
  stubLogout(() => problem(500, 'INTERNAL'));
  renderWithClient();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Đăng xuất' }));
  expect((await screen.findByText('Chưa đăng xuất được. Hãy thử lại.')).getAttribute('role')).toBe(
    'alert',
  );
  expect(replace).not.toHaveBeenCalled();
});

it('forgot password logs out then goes to login with the return path', async () => {
  const order: string[] = [];
  stubLogout(() => new Response(null, { status: 204 }), order);
  renderWithClient();
  const user = userEvent.setup();
  await user.click(await screen.findByRole('button', { name: 'Quên mật khẩu hiện tại?' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap?tiep-tuc=/tai-khoan'));
  expect(order).toEqual(['logout']);
});

it('renders the same account tab when phase2 is on', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: Request | string) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('/portal/public/home'))
        return json({
          spa: {
            displayName: 'S',
            intro: null,
            primaryColor: 'b6457f',
            showPrices: true,
            termsVersion: null,
            logoUrl: null,
            coverUrl: null,
          },
          branches: [],
          serviceGroups: [],
          features: { phase2: true },
        });
      if (url.includes('/portal/me/push-subscriptions'))
        return json({ subscribed: false, vapidPublicKey: null });
      if (url.includes('/portal/me/consents'))
        return json({
          portalClinicalView: null,
          clinicalDataGranted: true,
          clinicalViewAllowed: false,
          currentTextVersion: 'v',
        });
      if (url.endsWith('/portal/me')) return signedIn();
      return problem(404, 'PORTAL_UNAVAILABLE');
    }),
  );
  renderTab();
  expect(await screen.findByRole('button', { name: 'Đăng xuất' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Đổi mật khẩu' })).toBeTruthy();
});
