// @vitest-environment jsdom
// S1-17j: the signed-in frame. The API is a scripted fetch; nothing leaves the process.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppShell } from '../components/app/app-shell';
import { AuthProvider } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const replace = vi.fn();
let pathname = '/';
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(search),
}));

const A = '0190b2c0-0000-7000-8000-00000000000a';
const B = '0190b2c0-0000-7000-8000-00000000000b';
const USER = '0190b2c0-0000-7000-8000-0000000000aa';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const me = (branches: { id: string; name: string }[]) => ({
  user: { id: USER, fullName: 'Nguyễn Thị Lan', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches,
  permissions: {},
});

function mockApi(options: { refresh: number; me?: unknown }) {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname;
      calls.push(`${request.method} ${path}`);
      if (path === '/api/auth/refresh') {
        return options.refresh === 200
          ? json({ accessToken: 'T', tokenType: 'Bearer', expiresIn: 900 })
          : json(
              {
                type: 'about:blank',
                title: 'x',
                status: options.refresh,
                code: 'AUTH_REFRESH_INVALID',
                instance: '/',
                requestId: 'r',
              },
              options.refresh,
            );
      }
      if (path === '/api/me') return json(options.me);
      return new Response(null, { status: 204 });
    }),
  );
  return calls;
}

function renderShell() {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <AuthProvider>
          <AppShell>
            <p>Nội dung trang</p>
          </AppShell>
        </AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}

beforeEach(() => {
  replace.mockClear();
  pathname = '/';
  search = '';
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AppShell', () => {
  it('sends an anonymous visitor to the login page, remembering where they were', async () => {
    pathname = '/khach-hang';
    search = 'trang=2';
    mockApi({ refresh: 401 });
    renderShell();
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith('/dang-nhap?next=%2Fkhach-hang%3Ftrang%3D2'),
    );
    expect(screen.queryByText('Nội dung trang')).toBeNull();
  });

  it('shows a retry, not the login page, when the server cannot be reached', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    renderShell();
    expect(await screen.findByText('Không kết nối được máy chủ')).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it('draws the frame for a signed-in user, with the menu and a skip link', async () => {
    mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    expect(await screen.findByText('Nội dung trang')).toBeTruthy();
    expect(screen.getByText('Nguyễn Thị Lan')).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Menu chính' })).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Trang chủ' }).getAttribute('aria-current')).toBe(
      'page',
    );
    expect(screen.getByRole('link', { name: 'Bỏ qua tới nội dung chính' })).toBeTruthy();
    // One branch: nothing to choose.
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('offers the branches, remembers the choice on the device and restores it', async () => {
    const branches = [
      { id: A, name: 'Cơ sở Q1' },
      { id: B, name: 'Cơ sở Q7' },
    ];
    mockApi({ refresh: 200, me: me(branches) });
    const first = renderShell();
    const select = await screen.findByRole('combobox', { name: 'Cơ sở' });
    expect((select as HTMLSelectElement).value).toBe('');
    await userEvent.selectOptions(select, B);
    expect(localStorage.getItem(`spamkt.branch.${USER}`)).toBe(B);
    first.unmount();

    mockApi({ refresh: 200, me: me(branches) });
    renderShell();
    expect(
      ((await screen.findByRole('combobox', { name: 'Cơ sở' })) as HTMLSelectElement).value,
    ).toBe(B);
  });

  it('logs out through the API and leaves for the login page', async () => {
    const calls = mockApi({ refresh: 200, me: me([{ id: A, name: 'Cơ sở Q1' }]) });
    renderShell();
    await userEvent.click(await screen.findByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dang-nhap'));
    expect(calls).toContain('POST /api/auth/logout');
  });
});
