// @vitest-environment jsdom
// S1-18a: login (password, one-time code). A scripted fetch stands in for the API; the wrong-password
// message is the same for every failure, and nothing secret reaches storage or the URL.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LoginFlow } from '../components/auth/login-flow';
import { AuthProvider } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const replace = vi.fn();
let query = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => new URLSearchParams(query),
}));

const CHALLENGE = '0190b2c0-0000-7000-8000-00000000c0de';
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
const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
// A Response body is read once: every call needs its own.
const token = () => ok({ accessToken: 'TOKEN-1', tokenType: 'Bearer', expiresIn: 900 });
const otpRequired = () =>
  ok({
    status: 'otp_required',
    challengeId: CHALLENGE,
    expiresAt: new Date(Date.now() + 5 * 60_000).toISOString(),
  });

// The API's clock runs `skewMs` ahead of the device's: its Date header and expiresAt are in its time.
const otpRequiredSkewed = (skewMs: number) => {
  const serverNow = Date.now() + skewMs;
  return new Response(
    JSON.stringify({
      status: 'otp_required',
      challengeId: CHALLENGE,
      expiresAt: new Date(serverNow + 5 * 60_000).toISOString(),
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json', Date: new Date(serverNow).toUTCString() },
    },
  );
};

type Handler = (path: string, body: Record<string, string>) => Response | Promise<Response>;
function mockApi(handler: Handler) {
  const bodies: { path: string; body: Record<string, string> }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const path = new URL(request.url).pathname.replace('/api', '');
      const text = await request.text();
      const body = text ? (JSON.parse(text) as Record<string, string>) : {};
      bodies.push({ path, body });
      return handler(path, body);
    }),
  );
  return bodies;
}

function renderLogin() {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <LoginFlow />
        </AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}

async function fillAndSubmit(identifier = '0912 345 678', password = 'Mat-khau-dung-1') {
  await userEvent.type(screen.getByLabelText('Số điện thoại hoặc email'), identifier);
  await userEvent.type(screen.getByLabelText('Mật khẩu'), password);
  await userEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
}

beforeEach(() => {
  replace.mockClear();
  query = '';
  localStorage.clear();
  sessionStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('password step', () => {
  it('logs in and goes to the safe next target, keeping the token out of storage', async () => {
    query = 'next=%2Fkhach-hang';
    const bodies = mockApi(() => token());
    renderLogin();
    await fillAndSubmit();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/khach-hang'));
    expect(bodies[0]).toEqual({
      path: '/auth/login',
      body: { identifier: '0912 345 678', password: 'Mat-khau-dung-1' },
    });
    expect(localStorage.length + sessionStorage.length).toBe(0);
    expect(JSON.stringify(replace.mock.calls)).not.toContain('TOKEN-1');
  });

  it.each(['https://evil.example', '//evil.example', '/\\evil.example', 'javascript:alert(1)'])(
    'ignores the unsafe next %s',
    async (unsafe) => {
      query = `next=${encodeURIComponent(unsafe)}`;
      mockApi(() => token());
      renderLogin();
      await fillAndSubmit();
      await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    },
  );

  it('says only "wrong credentials" and empties the password, whatever the cause', async () => {
    mockApi(() => problem(401, 'AUTH_INVALID_CREDENTIALS'));
    renderLogin();
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain('Sai thông tin đăng nhập.');
    expect((screen.getByLabelText('Mật khẩu') as HTMLInputElement).value).toBe('');
    expect(screen.getByLabelText('Mật khẩu').getAttribute('aria-invalid')).toBe('true');
    expect(replace).not.toHaveBeenCalled();
  });

  it('tells how long to wait on 429 from Retry-After', async () => {
    mockApi(() => problem(429, 'AUTH_TOO_MANY_ATTEMPTS', { 'Retry-After': '540' }));
    renderLogin();
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain('Thử lại sau 9 phút.');
  });

  it('handles 503 and a network failure without leaking detail', async () => {
    mockApi(() => problem(503, 'SERVICE_UNAVAILABLE'));
    renderLogin();
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa đăng nhập được');
    cleanup();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Promise.reject(new TypeError('Failed to fetch'))),
    );
    renderLogin();
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain('Chưa đăng nhập được');
  });

  it('shows the unknown-host error above a form that stays usable, keeping the identifier', async () => {
    mockApi(() => problem(404, 'TENANT_NOT_FOUND'));
    renderLogin();
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain('Địa chỉ này không tồn tại');
    expect((screen.getByLabelText('Số điện thoại hoặc email') as HTMLInputElement).value).toBe(
      '0912 345 678',
    );
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
  });

  it('asks for each missing field and sends nothing', async () => {
    const bodies = mockApi(() => token());
    renderLogin();
    await userEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Nhập số điện thoại hoặc email.',
    );
    await userEvent.type(screen.getByLabelText('Số điện thoại hoặc email'), 'a@b.vn');
    await userEvent.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Nhập mật khẩu.');
    expect(bodies).toHaveLength(0);
  });

  it('reveals the password on request and explains "forgot password"', async () => {
    renderLogin();
    const field = screen.getByLabelText('Mật khẩu') as HTMLInputElement;
    expect(field.type).toBe('password');
    await userEvent.click(screen.getByRole('button', { name: 'Hiện mật khẩu' }));
    expect(field.type).toBe('text');
    expect(screen.getByRole('button', { name: 'Ẩn mật khẩu' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    const forgot = screen.getByRole('button', { name: 'Quên mật khẩu?' });
    expect(forgot.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(forgot);
    expect(screen.getByText(/Nhờ quản lý/)).toBeTruthy();
  });

  it('still calls the API when the browser claims to be offline; a failed call then says so', async () => {
    const bodies = mockApi(() => token());
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderLogin();
    await fillAndSubmit();
    expect(bodies).toHaveLength(1);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    vi.restoreAllMocks();
  });

  it('says there is no connection when the call fails and the browser is offline', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new TypeError('network');
      }),
    );
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    renderLogin();
    await fillAndSubmit();
    expect((await screen.findByRole('alert')).textContent).toContain('Không có kết nối');
    vi.restoreAllMocks();
  });
});

describe('one-time code step', () => {
  async function toOtp(handler: Handler) {
    mockApi((path, body) => (path === '/auth/login' ? otpRequired() : handler(path, body)));
    renderLogin();
    await fillAndSubmit();
    return screen.findByLabelText('Mã xác thực');
  }

  it('moves to the code step without keeping the password, then logs in', async () => {
    const field = await toOtp(() => token());
    expect(screen.queryByLabelText('Mật khẩu')).toBeNull();
    expect(field.getAttribute('autocomplete')).toBe('one-time-code');
    await userEvent.type(field, '481903');
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
  });

  it('sends the challenge and the code, and keeps only digits (paste)', async () => {
    const seen: Record<string, string>[] = [];
    const field = await toOtp((_, body) => {
      seen.push(body);
      return token();
    });
    await userEvent.click(field);
    await userEvent.paste('48 19-03x77');
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await waitFor(() => expect(seen).toEqual([{ challengeId: CHALLENGE, code: '481903' }]));
  });

  it('asks for six digits before calling the API', async () => {
    const field = await toOtp(() => token());
    await userEvent.type(field, '123');
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Nhập đủ 6 số.');
  });

  it('reports a wrong code, and goes back to the password after five', async () => {
    const field = await toOtp(() => problem(401, 'OTP_INVALID'));
    for (let attempt = 1; attempt <= 4; attempt++) {
      await userEvent.type(field, '000000');
      await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
      expect((await screen.findByRole('alert')).textContent).toContain('Mã không đúng');
      await waitFor(() => expect((field as HTMLInputElement).value).toBe(''));
    }
    await userEvent.type(field, '000000');
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    expect(await screen.findByText('Nhập sai quá nhiều lần. Vui lòng đăng nhập lại.')).toBeTruthy();
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
  });

  it('resends up to three times, counting down, then says none are left', async () => {
    const calls: string[] = [];
    await toOtp((path) => {
      calls.push(path);
      return new Response(null, { status: 204 });
    });
    for (const left of [3, 2, 1]) {
      await userEvent.click(screen.getByRole('button', { name: `Gửi lại mã (còn ${left} lần)` }));
      expect(await screen.findByText('Đã gửi mã mới.')).toBeTruthy();
    }
    expect(calls).toEqual(['/auth/otp/resend', '/auth/otp/resend', '/auth/otp/resend']);
    const none = screen.getByRole('button', { name: 'Đã hết lượt gửi lại mã' });
    expect(none.getAttribute('aria-disabled')).toBe('true');
  });

  it('counts down and returns to the password step when the code expires', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    await toOtp(() => token());
    expect(screen.getByText(/Mã hết hạn sau 0[45]:/)).toBeTruthy();
    act(() => {
      vi.advanceTimersByTime(5 * 60_000 + 1500);
    });
    expect(await screen.findByText('Mã đã hết hạn. Vui lòng đăng nhập lại.')).toBeTruthy();
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
  });

  it.each([10 * 60_000, -10 * 60_000])(
    'measures the code lifetime on the server clock (device off by %i ms)',
    async (skew) => {
      mockApi((path) => (path === '/auth/login' ? otpRequiredSkewed(skew) : token()));
      renderLogin();
      await fillAndSubmit();
      await screen.findByLabelText('Mã xác thực');
      expect(screen.getByText(/Mã hết hạn sau 0[45]:/)).toBeTruthy();
      expect(screen.queryByLabelText('Mật khẩu')).toBeNull();
    },
  );

  it('keeps counting wrong codes across a resend, as the server does', async () => {
    await toOtp((path) =>
      path === '/auth/otp/resend'
        ? new Response(null, { status: 204 })
        : problem(401, 'OTP_INVALID'),
    );
    const field = screen.getByLabelText('Mã xác thực');
    const wrongCode = async () => {
      await userEvent.type(field, '111111');
      await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    };
    for (let i = 0; i < 4; i += 1) {
      await wrongCode();
      await screen.findByText('Mã không đúng hoặc đã hết hạn.');
    }
    await userEvent.click(screen.getByRole('button', { name: /Gửi lại mã/ }));
    await screen.findByText('Đã gửi mã mới.');
    await wrongCode();
    expect(await screen.findByText('Nhập sai quá nhiều lần. Vui lòng đăng nhập lại.')).toBeTruthy();
  });

  it('does not expire the step while a verify is in flight, and logs in on its answer', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let release: (r: Response) => void = () => {};
    await toOtp(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    await userEvent.type(screen.getByLabelText('Mã xác thực'), '481903');
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    act(() => {
      vi.advanceTimersByTime(5 * 60_000 + 2000);
    });
    expect(screen.queryByLabelText('Mật khẩu')).toBeNull();
    release(token());
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
  });

  it('ignores a verify answer that arrives after the user went back', async () => {
    let release: (r: Response) => void = () => {};
    await toOtp(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    await userEvent.type(screen.getByLabelText('Mã xác thực'), '481903');
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận' }));
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
    release(token());
    await act(async () => {
      await Promise.resolve();
    });
    expect(replace).not.toHaveBeenCalled();
  });

  it('goes back to the password step from "Quay lại"', async () => {
    await toOtp(() => token());
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
  });
});
