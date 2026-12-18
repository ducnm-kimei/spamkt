// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AccountTab } from '../components/account-tab';
import { PortalQueryProvider } from '../lib/portal/public';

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

beforeEach(() => {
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
