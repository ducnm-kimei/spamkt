// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CUSTOMER_APP_TERMS_CURRENT_VERSION } from '@spamkt/shared';
import { FormStep } from '../components/auth-form-step';
import { AuthFlow } from '../components/auth-flow';
import { PortalQueryProvider, type PublicHome } from '../lib/portal/public';

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace }),
  usePathname: () => '/dang-nhap',
  useSearchParams: () => new URLSearchParams(),
}));

const homeFor = (termsVersion: string | null): PublicHome => ({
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
  features: { phase2: false },
});

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });

const problemResponse = (code: string, status: number, options: { retryAfter?: string } = {}) => {
  const headers: Record<string, string> = { 'content-type': 'application/problem+json' };
  if (options.retryAfter !== undefined) headers['retry-after'] = options.retryAfter;
  return new Response(
    JSON.stringify({
      type: 'about:blank',
      title: 'Error',
      status,
      code,
      instance: '/portal/auth/register',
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

type Handler = (body: unknown, callIndex: number) => Response | Promise<Response>;

function stubPortal(
  handlers: Partial<Record<'start' | 'verify' | 'reset' | 'register', Handler>> = {},
  termsVersion: string | null = CUSTOMER_APP_TERMS_CURRENT_VERSION,
) {
  const calls: CapturedCall[] = [];
  const perPath: Record<string, number> = {};
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    calls.push({ url, method: request.method, body });
    const index = perPath[url.pathname] ?? 0;
    perPath[url.pathname] = index + 1;
    if (url.pathname === '/api/portal/public/home') return jsonResponse(homeFor(termsVersion));
    if (url.pathname === '/api/portal/me') {
      return problemResponse('PORTAL_SESSION_INVALID', 401);
    }
    if (url.pathname === '/api/portal/auth/start') {
      return handlers.start
        ? handlers.start(body, index)
        : jsonResponse({ status: 'accepted' }, 202);
    }
    if (url.pathname === '/api/portal/auth/verify') {
      if (handlers.verify) return handlers.verify(body, index);
      const parsed = body as { purpose?: string };
      return jsonResponse({
        ticket: 'ticket-1',
        purpose: parsed.purpose ?? 'register',
        expiresAt: '2026-12-17T00:00:00.000Z',
      });
    }
    if (url.pathname === '/api/portal/auth/reset') {
      return handlers.reset ? handlers.reset(body, index) : new Response(null, { status: 204 });
    }
    if (url.pathname === '/api/portal/auth/register') {
      return handlers.register
        ? handlers.register(body, index)
        : new Response(null, { status: 204 });
    }
    throw new Error(`unexpected request ${url.pathname}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, fetchMock };
}

const callsTo = (calls: CapturedCall[], path: string) =>
  calls.filter((call) => call.url.pathname === path);

async function enterCode(user: ReturnType<typeof userEvent.setup>, purpose: 'register' | 'reset') {
  render(
    <PortalQueryProvider>
      <AuthFlow />
    </PortalQueryProvider>,
  );
  await screen.findByLabelText('Số điện thoại');
  await user.click(
    screen.getByRole('button', { name: purpose === 'register' ? 'Đăng ký' : 'Quên mật khẩu' }),
  );
  await screen.findByRole('button', { name: 'Nhận mã Zalo' });
  await user.type(screen.getByLabelText('Số điện thoại'), '0901234567');
  await user.click(screen.getByRole('button', { name: 'Nhận mã Zalo' }));
  await screen.findByLabelText('Mã 6 số');
  await user.type(screen.getByLabelText('Mã 6 số'), '123456');
  await user.click(screen.getByRole('button', { name: 'Xác minh' }));
}

async function enterRegisterForm(
  user: ReturnType<typeof userEvent.setup>,
  termsVersion: string | null = CUSTOMER_APP_TERMS_CURRENT_VERSION,
) {
  const portal = stubPortal({}, termsVersion);
  await enterCode(user, 'register');
  await screen.findByLabelText('Họ và tên');
  return portal;
}

async function fillRegister(
  user: ReturnType<typeof userEvent.setup>,
  { fullName = 'Nguyễn An', password = 'Secret12345' } = {},
) {
  await user.type(screen.getByLabelText('Họ và tên'), fullName);
  await user.type(screen.getByLabelText('Mật khẩu'), password);
  await user.click(screen.getByRole('checkbox', { name: 'Tôi đồng ý với điều khoản' }));
}

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  replace.mockReset();
});

describe('FormStep reset', () => {
  it('blocks a weak password inline and calls /auth/reset with ticket and password', async () => {
    const { calls } = stubPortal();
    const user = userEvent.setup();
    await enterCode(user, 'reset');
    await screen.findByLabelText('Mật khẩu mới');

    await user.type(screen.getByLabelText('Mật khẩu mới'), 'short');
    await user.click(screen.getByRole('button', { name: 'Lưu mật khẩu' }));
    expect(screen.getByRole('alert').textContent).toBe('Mật khẩu mới chưa đạt yêu cầu.');
    expect(callsTo(calls, '/api/portal/auth/reset')).toHaveLength(0);

    await user.clear(screen.getByLabelText('Mật khẩu mới'));
    await user.type(screen.getByLabelText('Mật khẩu mới'), 'Secret12345');
    await user.click(screen.getByRole('button', { name: 'Lưu mật khẩu' }));
    await waitFor(() => expect(callsTo(calls, '/api/portal/auth/reset')).toHaveLength(1));
    expect(callsTo(calls, '/api/portal/auth/reset')[0]?.body).toEqual({
      ticket: 'ticket-1',
      password: 'Secret12345',
    });
    expect(await screen.findByText('Đã đổi mật khẩu. Hãy đăng nhập.')).toBeTruthy();
    expect(screen.getByLabelText('Số điện thoại')).toBeTruthy();
  });
});

describe('FormStep register', () => {
  it('disables registration with the not-open copy when the spa has no terms version', async () => {
    const user = userEvent.setup();
    await enterRegisterForm(user, null);
    expect(screen.getByText('Đăng ký chưa mở. Hãy liên hệ spa.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Đăng ký' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('disables registration when the published terms version has no bundled text', async () => {
    const user = userEvent.setup();
    await enterRegisterForm(user, 'v9');
    expect(screen.getByText('Điều khoản chưa sẵn sàng.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Đăng ký' }) as HTMLButtonElement).disabled).toBe(
      true,
    );
  });

  it('keeps submit disabled until the terms checkbox is checked', async () => {
    const user = userEvent.setup();
    await enterRegisterForm(user);
    await user.type(screen.getByLabelText('Họ và tên'), 'Nguyễn An');
    await user.type(screen.getByLabelText('Mật khẩu'), 'Secret12345');
    const submit = screen.getByRole('button', { name: 'Đăng ký' }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await user.click(screen.getByRole('checkbox', { name: 'Tôi đồng ý với điều khoản' }));
    expect(submit.disabled).toBe(false);
  });

  it('sends exactly ticket, fullName, password, termsVersion and acceptTerms, keeping the draft', async () => {
    const user = userEvent.setup();
    const { calls } = await enterRegisterForm(user);
    sessionStorage.setItem('khach:booking-draft:v1', '{"v":1}');
    await fillRegister(user, { fullName: 'Nguyễn An', password: 'Secret12345' });
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    await waitFor(() => expect(callsTo(calls, '/api/portal/auth/register')).toHaveLength(1));
    expect(callsTo(calls, '/api/portal/auth/register')[0]?.body).toEqual({
      ticket: 'ticket-1',
      fullName: 'Nguyễn An',
      password: 'Secret12345',
      termsVersion: CUSTOMER_APP_TERMS_CURRENT_VERSION,
      acceptTerms: true,
    });
    expect(
      Object.keys(callsTo(calls, '/api/portal/auth/register')[0]?.body as object).sort(),
    ).toEqual(['acceptTerms', 'fullName', 'password', 'ticket', 'termsVersion'].sort());
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    expect(sessionStorage.getItem('khach:booking-draft:v1')).toBe('{"v":1}');
  });

  it('refetches home, unchecks the box and keeps the ticket on PORTAL_TERMS_OUTDATED', async () => {
    let registerAttempts = 0;
    const user = userEvent.setup();
    const portal = stubPortal({
      register: () => {
        registerAttempts += 1;
        return registerAttempts === 1
          ? problemResponse('PORTAL_TERMS_OUTDATED', 409)
          : new Response(null, { status: 204 });
      },
    });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user);
    const homeCalls = () => callsTo(portal.calls, '/api/portal/public/home');
    expect(homeCalls()).toHaveLength(1);
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    expect(await screen.findByText('Điều khoản đã đổi. Hãy đọc lại và đồng ý.')).toBeTruthy();
    await waitFor(() => expect(homeCalls()).toHaveLength(2));
    expect(
      (screen.getByRole('checkbox', { name: 'Tôi đồng ý với điều khoản' }) as HTMLInputElement)
        .checked,
    ).toBe(false);
    expect(screen.getByLabelText('Họ và tên')).toBeTruthy();

    await user.click(screen.getByRole('checkbox', { name: 'Tôi đồng ý với điều khoản' }));
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    await waitFor(() => expect(callsTo(portal.calls, '/api/portal/auth/register')).toHaveLength(2));
    expect(callsTo(portal.calls, '/api/portal/auth/register')[1]?.body).toMatchObject({
      ticket: 'ticket-1',
    });
  });

  it('shows a form validation message instead of the phone error on 400 BAD_REQUEST', async () => {
    const user = userEvent.setup();
    stubPortal({ register: () => problemResponse('BAD_REQUEST', 400) });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user);
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    expect(await screen.findByText('Thông tin chưa đúng. Hãy kiểm tra lại.')).toBeTruthy();
    expect(screen.queryByText('Số điện thoại chưa đúng.')).toBeNull();
    expect(screen.getByLabelText('Họ và tên')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Đăng ký' }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it('shows the neutral notice and keeps the ticket on PORTAL_REGISTER_UNAVAILABLE', async () => {
    const user = userEvent.setup();
    const portal = stubPortal({
      register: () => problemResponse('PORTAL_REGISTER_UNAVAILABLE', 409),
    });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user);
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    expect(await screen.findByText('Chưa thể hoàn tất đăng ký, hãy nhờ spa hỗ trợ.')).toBeTruthy();
    expect(screen.getByLabelText('Họ và tên')).toBeTruthy();
    expect(callsTo(portal.calls, '/api/portal/auth/verify')).toHaveLength(1);
  });

  it('returns to login with a notice on PORTAL_ACCOUNT_EXISTS', async () => {
    const user = userEvent.setup();
    stubPortal({ register: () => problemResponse('PORTAL_ACCOUNT_EXISTS', 409) });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user);
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    expect(
      await screen.findByText('Số này đã có tài khoản. Hãy đăng nhập hoặc đặt lại mật khẩu.'),
    ).toBeTruthy();
    expect(screen.getByLabelText('Số điện thoại')).toBeTruthy();
    expect(screen.getByLabelText('Mật khẩu')).toBeTruthy();
    expect(screen.queryByLabelText('Họ và tên')).toBeNull();
  });

  it('returns to the phone step with the proof error on PORTAL_PROOF_INVALID', async () => {
    const user = userEvent.setup();
    stubPortal({ register: () => problemResponse('PORTAL_PROOF_INVALID', 400) });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user);
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    expect(await screen.findByText('Mã không dùng được. Hãy xin mã mới.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Nhận mã Zalo' })).toBeTruthy();
    expect(screen.queryByLabelText('Họ và tên')).toBeNull();
  });

  it('shows a countdown and disables submit on 429 with Retry-After', async () => {
    const user = userEvent.setup();
    stubPortal({
      register: () => problemResponse('RATE_LIMITED', 429, { retryAfter: '12' }),
    });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user);
    const submit = screen.getByRole('button', { name: 'Đăng ký' }) as HTMLButtonElement;
    await user.click(submit);
    expect(await screen.findByText('Thử lại sau 12 giây')).toBeTruthy();
    expect(submit.disabled).toBe(true);
  });

  it('shows the busy message and keeps field values on 503', async () => {
    const user = userEvent.setup();
    stubPortal({ register: () => problemResponse('HTTP_503', 503) });
    await enterCode(user, 'register');
    await screen.findByLabelText('Họ và tên');
    await fillRegister(user, { fullName: 'Nguyễn An', password: 'Secret12345' });
    await user.click(screen.getByRole('button', { name: 'Đăng ký' }));
    expect(await screen.findByText('Hệ thống đang bận, hãy thử lại sau.')).toBeTruthy();
    expect((screen.getByLabelText('Họ và tên') as HTMLInputElement).value).toBe('Nguyễn An');
    expect((screen.getByLabelText('Mật khẩu') as HTMLInputElement).value).toBe('Secret12345');
  });

  it('uses autocomplete hints and links the terms text', () => {
    const home = homeFor(CUSTOMER_APP_TERMS_CURRENT_VERSION);
    const props = {
      ticket: 'ticket-1',
      home,
      onDone: vi.fn(),
      onAccountExists: vi.fn(),
      onTermsOutdated: vi.fn(),
    };
    const { unmount } = render(<FormStep purpose="register" {...props} />);
    const name = screen.getByLabelText('Họ và tên') as HTMLInputElement;
    const password = screen.getByLabelText('Mật khẩu') as HTMLInputElement;
    expect(name.getAttribute('autocomplete')).toBe('name');
    expect(password.type).toBe('password');
    expect(password.getAttribute('autocomplete')).toBe('new-password');
    const link = screen.getByRole('link', { name: 'Đọc điều khoản' });
    expect(link.getAttribute('href')).toMatch(/\/dieu-khoan$/);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toContain('noopener');
    unmount();

    render(<FormStep purpose="reset" {...props} />);
    const newPassword = screen.getByLabelText('Mật khẩu mới') as HTMLInputElement;
    expect(newPassword.type).toBe('password');
    expect(newPassword.getAttribute('autocomplete')).toBe('new-password');
  });
});
