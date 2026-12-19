// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AuthLoginStep } from '../components/auth-login-step';

const { replace } = vi.hoisted(() => ({ replace: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));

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
      instance: '/portal/auth/login',
      requestId: 'test-1',
    }),
    { status, headers },
  );
};

function stubFetch(handler: (url: URL, body: unknown) => Response | Promise<Response>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const text = await request.clone().text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    return handler(new URL(request.url), body);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderStep() {
  const onRegister = vi.fn();
  const onReset = vi.fn();
  render(<AuthLoginStep onRegister={onRegister} onReset={onReset} />);
  return { onRegister, onReset };
}

async function fillCredentials(
  user: ReturnType<typeof userEvent.setup>,
  phone = '0901234567',
  password = 'Secret123',
) {
  await user.type(screen.getByLabelText('Số điện thoại'), phone);
  await user.type(screen.getByLabelText('Mật khẩu'), password);
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  replace.mockReset();
});

describe('AuthLoginStep', () => {
  it('shows an inline phone error and sends no request for an invalid phone', async () => {
    const user = userEvent.setup();
    const fetchMock = stubFetch(() => new Response(null, { status: 204 }));
    renderStep();
    await fillCredentials(user, '12', 'Secret123');
    await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect(screen.getByRole('alert').textContent).toBe('Số điện thoại chưa đúng.');
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });

  it('redirects home and clears the password after a 204 login', async () => {
    const user = userEvent.setup();
    stubFetch(() => new Response(null, { status: 204 }));
    renderStep();
    await fillCredentials(user);
    await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/'));
    expect((screen.getByLabelText('Mật khẩu') as HTMLInputElement).value).toBe('');
  });

  it.each(['sai mật khẩu', 'tài khoản tạm khóa'])(
    'shows the same single login error for any 401 (%s)',
    async (title) => {
      const user = userEvent.setup();
      stubFetch(() => problemResponse('PORTAL_LOGIN_FAILED', 401, { title }));
      renderStep();
      await fillCredentials(user);
      await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));
      expect(await screen.findByText('Số điện thoại hoặc mật khẩu chưa đúng.')).toBeTruthy();
      expect(screen.getAllByText('Số điện thoại hoặc mật khẩu chưa đúng.')).toHaveLength(1);
      expect(screen.queryByText(title)).toBeNull();
    },
  );

  it('disables submit and counts down on a 429 with Retry-After', async () => {
    const user = userEvent.setup();
    stubFetch(() => problemResponse('RATE_LIMITED', 429, { retryAfter: '12' }));
    renderStep();
    await fillCredentials(user);
    const submit = screen.getByRole('button', { name: 'Đăng nhập' });
    await user.click(submit);
    expect(await screen.findByText('Thử lại sau 12 giây')).toBeTruthy();
    expect((submit as HTMLButtonElement).disabled).toBe(true);
  });

  it.each([[null], ['0']])(
    'falls back to 60 seconds when Retry-After is %s',
    async (retryAfter) => {
      const user = userEvent.setup();
      stubFetch(() =>
        problemResponse('RATE_LIMITED', 429, retryAfter === null ? {} : { retryAfter }),
      );
      renderStep();
      await fillCredentials(user);
      await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));
      expect(await screen.findByText('Thử lại sau 60 giây')).toBeTruthy();
    },
  );

  it('shows the busy message and keeps field values on a 503', async () => {
    const user = userEvent.setup();
    stubFetch(() => problemResponse('HTTP_503', 503));
    renderStep();
    await fillCredentials(user);
    await user.click(screen.getByRole('button', { name: 'Đăng nhập' }));
    expect(await screen.findByText('Hệ thống đang bận, hãy thử lại sau.')).toBeTruthy();
    expect(screen.queryByText('Số điện thoại hoặc mật khẩu chưa đúng.')).toBeNull();
    expect((screen.getByLabelText('Số điện thoại') as HTMLInputElement).value).toBe('0901234567');
    expect((screen.getByLabelText('Mật khẩu') as HTMLInputElement).value).toBe('Secret123');
  });

  it('marks the form busy and disables submit while the request is in flight', async () => {
    const user = userEvent.setup();
    stubFetch(() => new Promise<Response>(() => undefined));
    renderStep();
    await fillCredentials(user);
    const submit = screen.getByRole('button', { name: 'Đăng nhập' }) as HTMLButtonElement;
    const form = submit.closest('form');
    await user.click(submit);
    await waitFor(() => expect(form?.getAttribute('aria-busy')).toBe('true'));
    expect(submit.getAttribute('aria-busy')).toBe('true');
    expect(submit.disabled).toBe(true);
  });

  it('uses the expected autocomplete, input mode and input types', () => {
    renderStep();
    const phone = screen.getByLabelText('Số điện thoại') as HTMLInputElement;
    const password = screen.getByLabelText('Mật khẩu') as HTMLInputElement;
    expect(phone.type).toBe('tel');
    expect(phone.getAttribute('inputmode')).toBe('tel');
    expect(phone.getAttribute('autocomplete')).toBe('tel');
    expect(password.type).toBe('password');
    expect(password.getAttribute('autocomplete')).toBe('current-password');
  });

  it('links to the customer terms page', () => {
    renderStep();
    expect(screen.getByRole('link', { name: 'Điều khoản sử dụng' }).getAttribute('href')).toBe(
      '/dieu-khoan',
    );
  });

  it('calls onRegister and onReset from the secondary buttons', async () => {
    const user = userEvent.setup();
    const { onRegister, onReset } = renderStep();
    const register = screen.getByRole('button', { name: 'Đăng ký' });
    const reset = screen.getByRole('button', { name: 'Quên mật khẩu' });
    expect(register.getAttribute('type')).toBe('button');
    expect(reset.getAttribute('type')).toBe('button');
    await user.click(register);
    await user.click(reset);
    expect(onRegister).toHaveBeenCalledOnce();
    expect(onReset).toHaveBeenCalledOnce();
  });
});
