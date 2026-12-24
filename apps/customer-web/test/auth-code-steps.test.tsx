// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useReducer, useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import viMessages from '../messages/vi.json';
import { AuthFlow } from '../components/auth-flow';
import { CodeStep } from '../components/auth-code-steps';
import { initialState, reduce, RESEND_SECONDS } from '../lib/portal/auth-flow';
import { PortalQueryProvider, type PublicBranch } from '../lib/portal/public';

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
  handlers: Partial<Record<'start' | 'verify', (body: unknown) => Response | Promise<Response>>> & {
    branches?: () => Response;
  } = {},
) {
  const calls: CapturedCall[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    const text = await request.clone().text();
    const body: unknown = text === '' ? undefined : JSON.parse(text);
    calls.push({ url, method: request.method, body });
    if (url.pathname === '/api/portal/public/home') return jsonResponse(home);
    if (url.pathname === '/api/portal/public/branches') {
      return handlers.branches ? handlers.branches() : jsonResponse({ branches: [] });
    }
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

function CodeHarness({
  purpose = 'register',
  phone = '+84901234567',
}: Readonly<{ purpose?: 'register' | 'reset'; phone?: string }>) {
  const [state, dispatch] = useReducer(reduce, {
    ...initialState,
    step: 'code' as const,
    purpose,
    phone,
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

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    document.querySelectorAll('dialog[open]').forEach((d) => (d as HTMLDialogElement).close());
  });
});

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const branch = (n: number, overrides: Partial<PublicBranch> = {}): PublicBranch => ({
  id: uid(n),
  name: `Cơ sở ${n}`,
  address: null,
  publicPhoneE164: `+8428123456${String(n).padStart(2, '0')}`,
  zaloUrl: `https://zalo.me/8428123456${String(n).padStart(2, '0')}`,
  ...overrides,
});

const HELP_TITLE = 'Chưa nhận được mã?';
const HELP_BODY = 'Nhắn tin cho spa trên Zalo để được cấp mã.';
const HELP_BUTTON = 'Gọi hoặc mở Zalo của spa';

async function settle(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
  for (let i = 0; i < 50; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function renderHarness(
  handlers: Parameters<typeof stubPortal>[0],
  props: Parameters<typeof CodeHarness>[0] = {},
) {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 11, 17, 0, 0, 0));
  const stub = stubPortal(handlers);
  const view = render(
    <PortalQueryProvider>
      <CodeHarness {...props} />
    </PortalQueryProvider>,
  );
  return { ...stub, ...view };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  replace.mockReset();
});

describe('auth code steps', () => {
  it.each(['Đăng ký', 'Quên mật khẩu'])(
    'warns about the Zalo condition on the phone step of %s',
    async (entry) => {
      stubPortal();
      const user = userEvent.setup();
      render(
        <PortalQueryProvider>
          <AuthFlow />
        </PortalQueryProvider>,
      );
      await user.click(await screen.findByRole('button', { name: entry }));
      expect(await screen.findByText(viMessages.auth.phone.requirement)).toBeTruthy();
    },
  );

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

    render(
      <PortalQueryProvider>
        <CodeHarness />
      </PortalQueryProvider>,
    );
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

  describe('code help block', () => {
    const one = () => jsonResponse({ branches: [branch(1)] });
    const region = () => screen.queryByRole('region', { name: HELP_TITLE });

    it('is hidden at t=0 and t=59 with an empty live region', async () => {
      const { container } = await renderHarness({ branches: one });
      await settle(0);
      expect(region()).toBeNull();
      expect(screen.queryByRole('button', { name: HELP_BUTTON })).toBeNull();
      const live = container.querySelector('[aria-live="polite"]');
      expect(live).not.toBeNull();
      expect(live?.textContent).toBe('');
      await settle(59000);
      expect(region()).toBeNull();
      expect(screen.queryByRole('button', { name: HELP_BUTTON })).toBeNull();
      expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe('');
    });

    it('shows at t=60 for register without disabling resend', async () => {
      await renderHarness({ branches: one });
      await settle(60000);
      expect(region()?.textContent).toContain(HELP_BODY);
      expect(screen.getByRole('button', { name: HELP_BUTTON })).toBeTruthy();
      expect(
        screen.getByRole('button', { name: 'Gửi lại mã' }).getAttribute('aria-disabled'),
      ).not.toBe('true');
    });

    it('shows identical text for reset and register', async () => {
      await renderHarness({ branches: one });
      await settle(60000);
      const registerText = region()?.textContent;
      cleanup();
      await renderHarness({ branches: one }, { purpose: 'reset' });
      await settle(60000);
      expect(registerText).toBeTruthy();
      expect(region()?.textContent).toBe(registerText);
    });

    it('does not depend on the phone number', async () => {
      const texts: (string | null | undefined)[] = [];
      for (const phone of ['+84901234567', '+84912345678']) {
        await renderHarness({ branches: one }, { phone });
        await settle(60000);
        texts.push(region()?.textContent);
        cleanup();
      }
      expect(texts[0]).toBeTruthy();
      expect(texts[0]).toBe(texts[1]);
      expect(texts[0]).not.toMatch(/\d/);
    });

    it('uses no wording about limits or account existence', async () => {
      const banned = /hạn mức|hết lượt|quá tải|hàng chờ|tra số|tra cứu|đã đăng ký|chưa đăng ký/i;
      for (const value of Object.values(viMessages.auth.code.help)) {
        expect(value).not.toMatch(banned);
      }
      await renderHarness({ branches: one });
      await settle(60000);
      expect(region()?.textContent).not.toMatch(banned);
    });

    it('opens the contact sheet with call and Zalo links for one branch', async () => {
      await renderHarness({ branches: one });
      await settle(60000);
      fireEvent.click(screen.getByRole('button', { name: HELP_BUTTON }));
      const dialog = screen.getByRole('dialog', { name: 'Liên hệ spa' });
      expect(dialog).toBeTruthy();
      const call = screen.getByRole('link', { name: /Gọi/ });
      expect(call.getAttribute('href')).toBe(`tel:${branch(1).publicPhoneE164}`);
      const zalo = screen.getByRole('link', { name: 'Mở Zalo (mở tab mới)' });
      expect(zalo.getAttribute('href')).toBe(branch(1).zaloUrl);
      expect(zalo.getAttribute('target')).toBe('_blank');
      expect(zalo.getAttribute('rel')).toBe('noopener noreferrer');
    });

    it('lets the user choose between two branches', async () => {
      await renderHarness({ branches: () => jsonResponse({ branches: [branch(1), branch(2)] }) });
      await settle(60000);
      fireEvent.click(screen.getByRole('button', { name: HELP_BUTTON }));
      expect(screen.getAllByRole('radio')).toHaveLength(2);
      fireEvent.click(screen.getAllByRole('radio')[1] as HTMLElement);
      expect(screen.getByRole('link', { name: 'Mở Zalo (mở tab mới)' }).getAttribute('href')).toBe(
        branch(2).zaloUrl,
      );
    });

    it('says the spa has no published contact when both fields are null', async () => {
      await renderHarness({
        branches: () =>
          jsonResponse({ branches: [branch(1, { publicPhoneE164: null, zaloUrl: null })] }),
      });
      await settle(60000);
      fireEvent.click(screen.getByRole('button', { name: HELP_BUTTON }));
      expect(screen.getByText('Spa chưa công bố liên hệ')).toBeTruthy();
    });

    it.each([
      ['500', () => problemResponse('HTTP_500', 500)],
      ['empty', () => jsonResponse({ branches: [] })],
    ])('keeps the sentence and no button when branches are %s', async (_name, branches) => {
      await renderHarness({ branches });
      await settle(60000);
      expect(region()?.textContent).toContain(HELP_BODY);
      expect(screen.queryByRole('button', { name: HELP_BUTTON })).toBeNull();
      expect(screen.queryByRole('alert')).toBeNull();
    });

    it('opens and closes by keyboard and returns focus to the button', async () => {
      await renderHarness({ branches: one });
      await settle(60000);
      vi.useRealTimers();
      const user = userEvent.setup();
      const button = screen.getByRole('button', { name: HELP_BUTTON });
      for (let i = 0; i < 10 && document.activeElement !== button; i += 1) await user.tab();
      expect(document.activeElement).toBe(button);
      await user.keyboard('{Enter}');
      expect(screen.getByRole('dialog', { name: 'Liên hệ spa' })).toBeTruthy();
      await user.keyboard('{Escape}');
      expect(screen.queryByRole('dialog', { name: 'Liên hệ spa' })).toBeNull();
      expect(document.activeElement).toBe(button);
    });

    it('does not steal focus when the block appears', async () => {
      await renderHarness({ branches: one });
      await settle(59000);
      const before = document.activeElement;
      await settle(1000);
      expect(region()).not.toBeNull();
      expect(document.activeElement).toBe(before);
    });

    it('sends exactly one start on resend and hides the block again', async () => {
      const { calls } = await renderHarness({ branches: one });
      await settle(60000);
      fireEvent.click(screen.getByRole('button', { name: 'Gửi lại mã' }));
      for (let i = 0; i < 20 && region() !== null; i += 1) await settle(0);
      expect(calls.filter((c) => c.url.pathname === '/api/portal/auth/start')).toHaveLength(1);
      expect(screen.getByRole('button', { name: 'Gửi lại sau 60 giây' })).toBeTruthy();
      expect(region()).toBeNull();
    });
  });
});
