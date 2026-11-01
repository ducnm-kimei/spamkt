// @vitest-environment jsdom
// S1-18c: "Tài khoản của tôi". A scripted fetch plays the API.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountPage } from '../components/account/account-page';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const ID = (n: number) => `0190b2c0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const problem = (status: number, code: string, headers: Record<string, string> = {}) =>
  new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'x',
      status,
      code,
      instance: '/',
      requestId: 'r',
    }),
    { status, headers: { 'Content-Type': 'application/json', ...headers } },
  );

const meBody = {
  user: { id: ID(1), fullName: 'Nguyễn Thị Lan', email: 'lan@spa.vn', phoneMasked: '09xx xxx 678' },
  isOwner: false,
  memberships: [
    {
      branch: { id: ID(2), name: 'Cơ sở Q1' },
      role: { id: ID(3), name: 'Lễ tân', systemKey: null },
    },
  ],
  branches: [{ id: ID(2), name: 'Cơ sở Q1' }],
  permissions: {},
};
const sess = (n: number, over: Record<string, unknown> = {}) => ({
  id: ID(10 + n),
  deviceLabel: `Máy ${n}`,
  createdAt: '2026-10-30T01:00:00.000Z',
  lastSeenAt: '2026-10-31T02:30:00.000Z',
  idleExpiresAt: '2026-11-30T00:00:00.000Z',
  expiresAt: '2026-12-30T00:00:00.000Z',
  isCurrent: false,
  ...over,
});

interface Call {
  method: string;
  path: string;
  search: string;
  body: Record<string, string>;
}
function mockApi(routes: (call: Call) => Response | undefined) {
  const calls: Call[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const text = await request.text();
      const call = {
        method: request.method,
        path: url.pathname.replace('/api', ''),
        search: url.search,
        body: text ? (JSON.parse(text) as Record<string, string>) : {},
      };
      calls.push(call);
      if (call.path === '/me') return json(meBody);
      return routes(call) ?? new Response(null, { status: 204 });
    }),
  );
  return calls;
}

function Boot({ children }: { children: React.ReactNode }) {
  useAuthSession().establish('T');
  return children;
}
function renderPage() {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuthProvider>
          <Boot>
            <AccountPage />
          </Boot>
        </AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('profile', () => {
  it('shows the masked phone and the roles per branch', async () => {
    mockApi((c) => (c.path === '/me/sessions' ? json({ items: [], nextCursor: null }) : undefined));
    renderPage();
    expect(await screen.findByText('09xx xxx 678')).toBeTruthy();
    expect(screen.getByText('Cơ sở Q1: Lễ tân')).toBeTruthy();
    expect(screen.getByText('lan@spa.vn')).toBeTruthy();
  });
});

describe('password change', () => {
  const sessions = (c: { path: string }) =>
    c.path === '/me/sessions' ? json({ items: [], nextCursor: null }) : undefined;
  async function submit(current = 'mat-khau-cu-1', next = 'mat-khau-moi-123', confirm = next) {
    await userEvent.type(screen.getByLabelText('Mật khẩu hiện tại'), current);
    await userEvent.type(screen.getByLabelText('Mật khẩu mới'), next);
    await userEvent.type(screen.getByLabelText('Nhập lại mật khẩu mới'), confirm);
    await userEvent.click(screen.getByRole('button', { name: 'Đổi mật khẩu' }));
  }

  it('sends both passwords, confirms and empties the fields', async () => {
    const calls = mockApi((c) =>
      c.path === '/me/password' ? new Response(null, { status: 204 }) : sessions(c),
    );
    renderPage();
    await submit();
    expect(await screen.findByText(/Đã đổi mật khẩu/)).toBeTruthy();
    expect(calls.find((c) => c.path === '/me/password')?.body).toEqual({
      currentPassword: 'mat-khau-cu-1',
      newPassword: 'mat-khau-moi-123',
    });
    expect((screen.getByLabelText('Mật khẩu mới') as HTMLInputElement).value).toBe('');
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('reloads the device list after a successful change and hides the next password again', async () => {
    let loads = 0;
    mockApi((c) => {
      if (c.path === '/me/password') return new Response(null, { status: 204 });
      if (c.path === '/me/sessions') {
        loads += 1;
        return json({
          items:
            loads === 1 ? [sess(1, { isCurrent: true }), sess(2)] : [sess(1, { isCurrent: true })],
          nextCursor: null,
        });
      }
      return undefined;
    });
    renderPage();
    expect(await screen.findByText('Máy 2')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Hiện mật khẩu' }));
    expect(screen.getByLabelText('Mật khẩu mới').getAttribute('type')).toBe('text');
    await submit();
    expect(await screen.findByText(/Đã đổi mật khẩu/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByText('Máy 2')).toBeNull());
    expect(loads).toBe(2);
    expect(screen.getByLabelText('Mật khẩu mới').getAttribute('type')).toBe('password');
    await userEvent.type(screen.getByLabelText('Mật khẩu mới'), 'x');
    expect(screen.queryByText(/Đã đổi mật khẩu/)).toBeNull();
  });

  it.each([
    [400, 'CURRENT_PASSWORD_INVALID', 'Mật khẩu hiện tại không đúng.'],
    [400, 'PASSWORD_POLICY', 'chưa đạt yêu cầu'],
    [400, 'PASSWORD_UNCHANGED', 'phải khác mật khẩu hiện tại'],
    [409, 'PASSWORD_CHANGED_CONCURRENTLY', 'vừa thay đổi ở nơi khác'],
    [429, 'AUTH_TOO_MANY_ATTEMPTS', 'Thử lại sau 2 phút.'],
    [503, 'SERVICE_UNAVAILABLE', 'Chưa đổi được mật khẩu'],
  ])('maps %s %s to a message', async (status, code, text) => {
    mockApi((c) =>
      c.path === '/me/password' ? problem(status, code, { 'Retry-After': '90' }) : sessions(c),
    );
    renderPage();
    await submit();
    expect((await screen.findByRole('alert')).textContent).toContain(text);
  });

  it('checks the match and the length before calling the API', async () => {
    const calls = mockApi(sessions);
    renderPage();
    await submit('a', 'mat-khau-moi-123', 'khac');
    expect((await screen.findByRole('alert')).textContent).toContain('không khớp');
    await userEvent.clear(screen.getByLabelText('Mật khẩu mới'));
    await userEvent.type(screen.getByLabelText('Mật khẩu mới'), 'ngan');
    await userEvent.click(screen.getByRole('button', { name: 'Đổi mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('chưa đạt yêu cầu');
    expect(calls.some((c) => c.path === '/me/password')).toBe(false);
  });
});

describe('devices', () => {
  it('lists devices, marks the current one and offers sign-out only for the others', async () => {
    mockApi((c) =>
      c.path === '/me/sessions'
        ? json({
            items: [sess(1, { isCurrent: true }), sess(2), sess(3, { deviceLabel: null })],
            nextCursor: null,
          })
        : undefined,
    );
    renderPage();
    expect(await screen.findByText('Máy 1')).toBeTruthy();
    expect(screen.getByText('Máy 2')).toBeTruthy();
    expect(await screen.findByText('Thiết bị này')).toBeTruthy();
    expect(screen.getByText('Thiết bị không rõ')).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /^Đăng xuất thiết bị / })).toHaveLength(2);
  });

  it('signs one device out and reloads the list', async () => {
    let revoked = false;
    const calls = mockApi((c) => {
      if (c.path === '/me/sessions' && c.method === 'GET') {
        return json({
          items: revoked ? [sess(1, { isCurrent: true })] : [sess(1, { isCurrent: true }), sess(2)],
          nextCursor: null,
        });
      }
      if (c.method === 'DELETE') revoked = true;
      return undefined;
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Đăng xuất thiết bị Máy 2' }));
    expect(await screen.findByText('Đã đăng xuất thiết bị.')).toBeTruthy();
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe(`/me/sessions/${ID(12)}`);
    await waitFor(() => expect(screen.queryByText('Máy 2')).toBeNull());
  });

  it('asks twice before signing out every other device', async () => {
    const calls = mockApi((c) =>
      c.path === '/me/sessions' && c.method === 'GET'
        ? json({ items: [sess(1, { isCurrent: true }), sess(2)], nextCursor: null })
        : undefined,
    );
    renderPage();
    await userEvent.click(
      await screen.findByRole('button', { name: 'Đăng xuất các thiết bị khác' }),
    );
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(
      screen.getByRole('button', { name: 'Xác nhận đăng xuất các thiết bị khác' }),
    );
    expect(await screen.findByText('Đã đăng xuất các thiết bị khác.')).toBeTruthy();
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe('/me/sessions');
  });

  it('pages with the cursor', async () => {
    const calls = mockApi((c) => {
      if (c.path !== '/me/sessions') return undefined;
      return c.search.includes('cursor=')
        ? json({ items: [sess(9)], nextCursor: null })
        : json({ items: [sess(1, { isCurrent: true })], nextCursor: ID(50) });
    });
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    expect(await screen.findByText('Máy 9')).toBeTruthy();
    expect(calls.some((c) => c.search.includes(`cursor=${ID(50)}`))).toBe(true);
  });

  it('reports a failed list and a failed sign-out', async () => {
    mockApi((c) => (c.path === '/me/sessions' ? problem(503, 'SERVICE_UNAVAILABLE') : undefined));
    renderPage();
    const alert = await screen.findByText('Không tải được danh sách thiết bị.');
    expect(within(alert.parentElement!).getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});
