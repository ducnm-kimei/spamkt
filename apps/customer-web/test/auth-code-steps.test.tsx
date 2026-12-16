// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useReducer, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthFlow } from '../components/auth-flow';
import { CodeStep } from '../components/auth-code-steps';
import { initialState, reduce, RESEND_SECONDS } from '../lib/portal/auth-flow';
import { PortalQueryProvider } from '../lib/portal/public';

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => '/dang-nhap',
  useSearchParams: () => new URLSearchParams(),
}));

const home = {
  spa: {
    displayName: 'Lavender Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: false,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  serviceGroups: [],
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const problemResponse = (
  code: string,
  status: number,
  options: { retryAfter?: string; title?: string } = {},
) => {
  const headers: Record<string, string> = { 'content-type': 'application/problem+json' };
  if (options.retryAfter !== undefined) headers['retry-after'] = options.retryAfter;
  return new Response(
    JSON.stringify({
      type: 'about:blank',
      title: options.title ?? 'Error',
      status,
      code,
      instance: '/portal/auth/verify',
      requestId: 'test-1',
    }),
    { status, headers },
  );
};

interface CapturedCall {
  url: URL;
  method: string;
  body: unknown;
}

function stubPortal(
  handlers: Partial<
    Record<'start' | 'verify', (body: unknown) => Response | Promise<Response>>
  > = {},
) {
  const calls: CapturedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    calls.push({ url, method: request.method, body });
    if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
    if (url.pathname === '/api/portal/me') {
      return problemResponse('PORTAL_SESSION_INVALID', 401);
    }
    if (url.pathname === '/api/portal/auth/start') {
      return handlers.start ? handlers.start(body) : jsonResponse({ status: 'accepted' }, 202);
    }
    if (url.pathname === '/api/portal/auth/verify') {
      return handlers.verify
        ? handlers.verify(body)
        : jsonResponse({
            ticket: 'ticket-1',
            purpose: 'register',
            expiresAt: '2026-12-17T00:00:00.000Z',
          });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

function CodeHarness() {
  const [state, dispatch] = useReducer(reduce, {
    ...initialState,
    step: 'code' as const,
    purpose: 'register' as const,
    phone: '+84901234567',
    resendAt: Date.now() + RESEND_SECONDS * 1000,
  });
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  return <CodeStep dispatch={dispatch} now={now} state={state} />;
}

async function enterCode(user: ReturnType<typeof userEvent.setup>) {
  render(
    <PortalQueryProvider>
      <AuthFlow />
    </PortalQueryProvider>,
  );
  await screen.findByLabelText('Số điện thoại');
  await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
  await screen.findByRole('button', { name: 'Nhận mã Zalo' });
  await user.type(screen.getByLabelText('Số điện thoại'), '0901234567');
  await user.click(screen.getByRole('button', { name: 'Nhận mã Zalo' }));
  await screen.findByLabelText('Mã 6 số');
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  replace.mockReset();
});

describe('auth code steps', () => {
  it('shows the neutral copy after start 202 and never says the code was sent', async () => {
    stubPortal();
    const user = userEvent.setup();
    await enterCode(user);
    expect(
      await screen.findByText(
        'Nếu số hợp lệ, mã sẽ gửi qua Zalo. Bạn cũng có thể nhờ spa cấp mã tại quầy.',
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/đã gửi/i)).toBeNull();
    expect(screen.getByText('Khóa sau 5 lần sai')).toBeTruthy();
  });

  it.each(['wrong', 'expired', 'used'])(
    'shows the same proof error for a %s code',
    async (reason) => {
      stubPortal({
        verify: () => problemResponse('PORTAL_PROOF_INVALID', 400, { title: reason }),
      });
      const user = userEvent.setup();
      await enterCode(user);
      await user.type(screen.getByLabelText('Mã 6 số'), '123456');
      await user.click(screen.getByRole('button', { name: 'Xác minh' }));
      expect(await screen.findByText('Mã không dùng được. Hãy xin mã mới.')).toBeTruthy();
      expect(screen.getAllByText('Mã không dùng được. Hãy xin mã mới.')).toHaveLength(1);
    },
  );

  it('disables verify after the fifth wrong code and shows the locked copy', async () => {
    const { calls } = stubPortal({
      verify: () => problemResponse('PORTAL_PROOF_INVALID', 400),
    });
    const user = userEvent.setup();
    await enterCode(user);
    await user.type(screen.getByLabelText('Mã 6 số'), '000000');
    const verifyCalls = () =>
      calls.filter((call) => call.url.pathname === '/api/portal/auth/verify');

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const button = screen.getByRole('button', { name: 'Xác minh' }) as HTMLButtonElement;
      await waitFor(() => expect(button.disabled).toBe(false));
      await user.click(button);
      await waitFor(() => expect(verifyCalls()).toHaveLength(attempt));
      await waitFor(() =>
        expect(
          (screen.getByRole('button', { name: 'Xác minh' }) as HTMLButtonElement).disabled,
        ).toBe(false),
      );
    }

    await user.click(screen.getByRole('button', { name: 'Xác minh' }));
    await waitFor(() => expect(verifyCalls()).toHaveLength(5));
    expect(await screen.findByText('Đã nhập sai nhiều lần. Hãy xin mã mới.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Xác minh' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('counts the resend cooldown down and starts again at zero', async () => {
    vi.useFakeTimers();
    const start = Date.UTC(2026, 11, 17, 0, 0, 0);
    vi.setSystemTime(start);
    const { calls } = stubPortal();
    const startCalls = () => calls.filter((call) => call.url.pathname === '/api/portal/auth/start');

    render(<CodeHarness />);
    let resend = screen.getByRole('button', { name: 'Gửi lại sau 60 giây' });
    expect(resend.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      vi.advanceTimersByTime(1000);
    });
    resend = screen.getByRole('button', { name: 'Gửi lại sau 59 giây' });
    expect(resend.getAttribute('aria-disabled')).toBe('true');

    await act(async () => {
      vi.advanceTimersByTime(59000);
    });
    resend = screen.getByRole('button', { name: 'Gửi lại mã' });
    expect(resend.getAttribute('aria-disabled')).not.toBe('true');

    fireEvent.click(resend);
    for (
      let i = 0;
      i < 20 && screen.queryByRole('button', { name: 'Gửi lại sau 60 giây' }) === null;
      i += 1
    ) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
      });
    }
    expect(startCalls()).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Gửi lại sau 60 giây' })).toBeTruthy();
  });

  it('shows a countdown when verify is rate limited', async () => {
    stubPortal({
      verify: () => problemResponse('RATE_LIMITED', 429, { retryAfter: '12' }),
    });
    const user = userEvent.setup();
    await enterCode(user);
    await user.type(screen.getByLabelText('Mã 6 số'), '123456');
    const verify = screen.getByRole('button', { name: 'Xác minh' }) as HTMLButtonElement;
    await user.click(verify);
    expect(await screen.findByText('Thử lại sau 12 giây')).toBeTruthy();
    expect(verify.disabled).toBe(true);
  });

  it('shows the busy message when verify answers 503', async () => {
    stubPortal({ verify: () => problemResponse('HTTP_503', 503) });
    const user = userEvent.setup();
    await enterCode(user);
    await user.type(screen.getByLabelText('Mã 6 số'), '123456');
    await user.click(screen.getByRole('button', { name: 'Xác minh' }));
    expect(await screen.findByText('Hệ thống đang bận, hãy thử lại sau.')).toBeTruthy();
    expect(screen.queryByText('Mã không dùng được. Hãy xin mã mới.')).toBeNull();
  });

  it('moves to the form step after verify 200', async () => {
    const { calls } = stubPortal();
    const user = userEvent.setup();
    await enterCode(user);
    await user.type(screen.getByLabelText('Mã 6 số'), '123456');
    await user.click(screen.getByRole('button', { name: 'Xác minh' }));
    await waitFor(() => expect(screen.queryByLabelText('Mã 6 số')).toBeNull());
    expect(calls.filter((call) => call.url.pathname === '/api/portal/auth/verify')).toHaveLength(1);
  });

  it('never puts the code in a request URL or storage', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem');
    const { calls } = stubPortal();
    const user = userEvent.setup();
    await enterCode(user);
    await user.type(screen.getByLabelText('Mã 6 số'), '654321');
    await user.click(screen.getByRole('button', { name: 'Xác minh' }));
    await waitFor(() => expect(screen.queryByLabelText('Mã 6 số')).toBeNull());
    expect(calls.some((call) => call.url.href.includes('654321'))).toBe(false);
    expect(setItem).not.toHaveBeenCalled();
  });
});
