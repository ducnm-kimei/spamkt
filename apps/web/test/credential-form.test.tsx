// @vitest-environment jsdom
// S1-18b: activation and reset links. The token rides in the URL fragment and leaves it at once.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CredentialForm } from '../components/auth/credential-form';
import { AuthProvider } from '../lib/auth/auth-provider';
import { readCredentialToken } from '../lib/auth/credential-hash';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const TOKEN = 'A'.repeat(42) + 'A';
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

function mockApi(answer: () => Response) {
  const bodies: Record<string, string>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      bodies.push(JSON.parse(await request.text()) as Record<string, string>);
      return answer();
    }),
  );
  return bodies;
}

function renderForm(purpose: 'activation' | 'reset' = 'activation', strict = false) {
  const Wrap = strict
    ? StrictMode
    : ({ children }: { children: React.ReactNode }) => <>{children}</>;
  return render(
    <Wrap>
      <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
        <QueryClientProvider client={new QueryClient()}>
          <AuthProvider>
            <CredentialForm purpose={purpose} />
          </AuthProvider>
        </QueryClientProvider>
      </IntlProvider>
    </Wrap>,
  );
}

async function fill(password: string, confirm = password) {
  await userEvent.type(screen.getByLabelText('Mật khẩu mới'), password);
  await userEvent.type(screen.getByLabelText('Nhập lại mật khẩu'), confirm);
}

beforeEach(() => {
  window.history.replaceState(null, '', `/kich-hoat#${TOKEN}`);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('readCredentialToken', () => {
  it('accepts only the canonical token', () => {
    expect(readCredentialToken(`#${TOKEN}`)).toBe(TOKEN);
    for (const bad of [
      '',
      '#',
      '#short',
      `#${TOKEN}x`,
      `#${'A'.repeat(42)}B`,
      `#${'!'.repeat(43)}`,
    ]) {
      expect(readCredentialToken(bad)).toBeNull();
    }
  });
});

describe('CredentialForm', () => {
  it('removes the token from the address bar and sends it with the password', async () => {
    const bodies = mockApi(() => new Response(null, { status: 204 }));
    renderForm();
    await screen.findByLabelText('Mật khẩu mới');
    expect(window.location.hash).toBe('');
    expect(window.location.pathname).toBe('/kich-hoat');
    await fill('mat-khau-moi-123');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect(await screen.findByText(/Tài khoản đã được kích hoạt/)).toBeTruthy();
    expect(bodies).toEqual([{ token: TOKEN, newPassword: 'mat-khau-moi-123' }]);
    expect(screen.getByRole('link', { name: 'Đến trang đăng nhập' }).getAttribute('href')).toBe(
      '/dang-nhap',
    );
    expect(localStorage.length + sessionStorage.length).toBe(0);
  });

  it('uses the reset wording for the reset page', async () => {
    mockApi(() => new Response(null, { status: 204 }));
    renderForm('reset');
    await fill('mat-khau-moi-123');
    await userEvent.click(await screen.findByRole('button', { name: 'Đặt mật khẩu mới' }));
    expect(await screen.findByText(/Đã đặt lại mật khẩu/)).toBeTruthy();
  });

  it.each(['', 'short', 'A'.repeat(44)])(
    'shows the dead-link card for the fragment "%s"',
    async (fragment) => {
      window.history.replaceState(null, '', `/kich-hoat#${fragment}`);
      const bodies = mockApi(() => new Response(null, { status: 204 }));
      renderForm();
      expect((await screen.findByRole('alert')).textContent).toContain('Link không còn hiệu lực');
      expect(screen.queryByLabelText('Mật khẩu mới')).toBeNull();
      expect(bodies).toHaveLength(0);
    },
  );

  it('shows the dead-link card when the server refuses the token, whatever the reason', async () => {
    mockApi(() => problem(400, 'CREDENTIAL_TOKEN_INVALID'));
    renderForm();
    await fill('mat-khau-moi-123');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Link không còn hiệu lực');
  });

  it('still shows the form under StrictMode (effects run twice) and clears the hash', async () => {
    renderForm('activation', true);
    expect(await screen.findByLabelText('Mật khẩu mới')).toBeTruthy();
    expect(window.location.hash).toBe('');
  });

  it('keeps the router history.state when it clears the hash', async () => {
    window.history.replaceState({ __NA: true, tree: 'x' }, '', `/kich-hoat#${TOKEN}`);
    renderForm();
    await screen.findByLabelText('Mật khẩu mới');
    expect(window.history.state).toEqual({ __NA: true, tree: 'x' });
  });

  it('does not block on navigator.onLine, and words a network failure as offline', async () => {
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const fetchMock = vi.fn(async () => {
      throw new TypeError('network');
    });
    vi.stubGlobal('fetch', fetchMock);
    renderForm();
    await fill('mat-khau-moi-123');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Không có kết nối');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
  });

  it('answers a 400 (e.g. password too long) with the policy, and never with login wording', async () => {
    mockApi(() => problem(400, 'BAD_REQUEST'));
    renderForm();
    await fill('mat-khau-moi-123');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    const text = (await screen.findByRole('alert')).textContent;
    expect(text).toContain('chưa đạt yêu cầu');
    expect(text).not.toContain('đăng nhập');
  });

  it('checks the length live and the match before sending', async () => {
    const bodies = mockApi(() => new Response(null, { status: 204 }));
    renderForm();
    const list = await screen.findByRole('list', { name: 'Mật khẩu cần' });
    expect(list.textContent).toContain('chưa đạt');
    await userEvent.type(screen.getByLabelText('Mật khẩu mới'), 'mat-khau-moi-123');
    expect(list.textContent).toContain('đạt');
    expect(list.textContent).not.toContain('chưa đạt');
    await userEvent.type(screen.getByLabelText('Nhập lại mật khẩu'), 'khac-hoan-toan');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('không khớp');
    expect(bodies).toHaveLength(0);
  });

  it('does not send a password under the minimum length', async () => {
    const bodies = mockApi(() => new Response(null, { status: 204 }));
    renderForm();
    await fill('ngan');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('chưa đạt yêu cầu');
    expect(bodies).toHaveLength(0);
  });

  it('reports a policy refusal from the server and keeps the form', async () => {
    mockApi(() => problem(400, 'PASSWORD_POLICY'));
    renderForm();
    await fill('0912345678-xyz');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('chưa đạt yêu cầu');
    expect(screen.getByLabelText('Mật khẩu mới')).toBeTruthy();
  });

  it('tells how long to wait on 429 and survives an outage', async () => {
    mockApi(() => problem(429, 'AUTH_TOO_MANY_ATTEMPTS', { 'Retry-After': '60' }));
    renderForm();
    await fill('mat-khau-moi-123');
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Thử lại sau 1 phút');
    mockApi(() => problem(503, 'SERVICE_UNAVAILABLE'));
    await userEvent.click(screen.getByRole('button', { name: 'Đặt mật khẩu' }));
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('Chưa lưu được mật khẩu'),
    );
  });
});
