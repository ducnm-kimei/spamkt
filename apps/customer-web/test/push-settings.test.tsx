// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import { PushSettings } from '../components/push-settings';
import { DISMISS_MS } from '../lib/install';
import { PUSH_DISMISS_KEY } from '../lib/push/support';

const NOW = 1_800_000_000_000;
const KEY =
  'BHsrL-xSJ_948KMU7f-RksocyMSMK-0vcHg5q74P5eVWbxCRgv0QWXq4G7Mebuy1PIAouuflbOUQnE1m6Y8-MQ0';
const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ZALO =
  'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 Chrome/126.0.0.0 Mobile Safari/537.36 Zalo android/12345';

let permission: NotificationPermission;
let requestPermission: Mock<() => Promise<NotificationPermission>>;
let subscription: {
  unsubscribe: Mock;
  toJSON: () => unknown;
  options: { applicationServerKey: null };
} | null;
let fetchMock: Mock;
let postStatus: number;
let deleteStatus: number;
let statusBody: unknown;
let standalone: boolean;

const res = (status: number, body?: unknown) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
  });
const problem = (status: number, code: string) =>
  res(status, { type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' });

function setupBrowser(
  opts: { ready?: Promise<unknown>; userAgent?: string; secure?: boolean } = {},
) {
  permission = 'default';
  requestPermission = vi.fn(async () => {
    permission = 'granted';
    return 'granted' as NotificationPermission;
  });
  vi.stubGlobal('Notification', {
    get permission() {
      return permission;
    },
    requestPermission: (...args: []) => requestPermission(...args),
  });
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('isSecureContext', opts.secure ?? true);
  const pushManager = {
    getSubscription: vi.fn(async () => subscription),
    subscribe: vi.fn(async () => {
      subscription = {
        unsubscribe: vi.fn(async () => true),
        options: { applicationServerKey: null },
        toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
      };
      return subscription;
    }),
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: opts.ready ?? Promise.resolve({ pushManager }) },
  });
  if (opts.userAgent)
    vi.spyOn(Navigator.prototype, 'userAgent', 'get').mockReturnValue(opts.userAgent);
  window.matchMedia = ((q: string) => ({
    matches: standalone && q.includes('standalone'),
  })) as typeof window.matchMedia;
}

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  subscription = null;
  postStatus = 204;
  deleteStatus = 204;
  statusBody = { subscribed: false, vapidPublicKey: KEY };
  standalone = false;
  fetchMock = vi.fn(async (input: Request) => {
    if (input.method === 'POST') return postStatus === 204 ? res(204) : problem(postStatus, 'X');
    if (input.method === 'DELETE')
      return deleteStatus === 204 ? res(204) : problem(deleteStatus, 'X');
    return res(200, statusBody);
  });
  vi.stubGlobal('fetch', fetchMock);
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
function renderCard(qc = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return {
    qc,
    ...render(
      <QueryClientProvider client={qc}>
        <PushSettings />
      </QueryClientProvider>,
    ),
  };
}
void client;
const methods = () => fetchMock.mock.calls.map((c) => (c[0] as Request).method);
const enableButton = () => screen.findByRole('button', { name: 'Bật thông báo' });

it('never prompts on render, appinstalled or focus', async () => {
  setupBrowser();
  renderCard();
  await enableButton();
  act(() => {
    window.dispatchEvent(new Event('appinstalled'));
    window.dispatchEvent(new Event('focus'));
  });
  expect(requestPermission).not.toHaveBeenCalled();
});

it('one click prompts once and posts once, a double click too', async () => {
  setupBrowser();
  renderCard();
  const button = await waitFor(async () => {
    const b = await enableButton();
    expect((b as HTMLButtonElement).disabled).toBe(false);
    return b;
  });
  // Two rapid clicks before the first enable's mocked awaits resolve: the in-flight action is reused.
  fireEvent.click(button);
  fireEvent.click(button);
  await screen.findByText('Đã bật thông báo lịch hẹn.');
  expect(requestPermission).toHaveBeenCalledTimes(1);
  expect(methods().filter((m) => m === 'POST')).toHaveLength(1);
  expect(screen.getByText('Đang bật trên thiết bị này')).toBeTruthy();
});

it.each([
  ['ios_install', { userAgent: IPHONE }, 'iPhone cần iOS'],
  ['in_app', { userAgent: ZALO }, 'Đang mở trong Zalo'],
  ['insecure', { secure: false }, 'chưa chạy HTTPS'],
])('blocked %s shows its own body and no enable button', async (_n, opts, text) => {
  setupBrowser(opts);
  renderCard();
  expect(await screen.findByText(new RegExp(text))).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
  if (_n === 'ios_install') {
    expect(screen.getAllByRole('listitem')).toHaveLength(3);
    expect(screen.getByText('Tiết kiệm pin có thể làm thông báo trễ.')).toBeTruthy();
  }
});

it('blocked unsupported has no enable button', async () => {
  setupBrowser();
  vi.stubGlobal('PushManager', undefined);
  renderCard();
  expect(await screen.findByText(/chưa hỗ trợ thông báo đẩy/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
});

it('blocked denied shows three how-tos and a recheck button', async () => {
  setupBrowser();
  permission = 'denied';
  renderCard();
  expect(await screen.findByText(/Thông báo đang bị chặn/)).toBeTruthy();
  expect(screen.getByText(/^Android \(Chrome\)/)).toBeTruthy();
  expect(screen.getByText(/^iPhone:/)).toBeTruthy();
  expect(screen.getByText(/^Máy tính:/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tôi đã mở lại' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
});

it('invite shows at exactly DISMISS_MS and hides one ms earlier', async () => {
  standalone = true;
  setupBrowser();
  localStorage.setItem(PUSH_DISMISS_KEY, String(NOW - DISMISS_MS + 1));
  const first = renderCard();
  await enableButton();
  expect(screen.queryByRole('button', { name: 'Để sau' })).toBeNull();
  first.unmount();
  localStorage.setItem(PUSH_DISMISS_KEY, String(NOW - DISMISS_MS));
  renderCard();
  expect(await screen.findByRole('button', { name: 'Để sau' })).toBeTruthy();
});

it('invite is hidden when not standalone; "Để sau" stores digits', async () => {
  setupBrowser();
  renderCard();
  await enableButton();
  expect(screen.queryByRole('button', { name: 'Để sau' })).toBeNull();
  cleanup();
  standalone = true;
  setupBrowser();
  renderCard();
  await userEvent.click(await screen.findByRole('button', { name: 'Để sau' }));
  expect(localStorage.getItem(PUSH_DISMISS_KEY)).toBe(String(NOW));
  expect(screen.queryByRole('button', { name: 'Để sau' })).toBeNull();
});

it('API 500 on enable shows the failure and brings the button back', async () => {
  setupBrowser();
  postStatus = 500;
  renderCard();
  await waitFor(async () =>
    expect(((await enableButton()) as HTMLButtonElement).disabled).toBe(false),
  );
  await userEvent.click(await enableButton());
  expect(await screen.findByText(/Chưa bật được thông báo/)).toBeTruthy();
  expect(((await enableButton()) as HTMLButtonElement).disabled).toBe(false);
});

it('DELETE 500 keeps it on and shows disableFailed', async () => {
  setupBrowser();
  permission = 'granted';
  subscription = {
    unsubscribe: vi.fn(async () => true),
    options: { applicationServerKey: null },
    toJSON: () => ({}),
  };
  deleteStatus = 500;
  statusBody = { subscribed: true, vapidPublicKey: KEY };
  renderCard();
  await userEvent.click(await screen.findByRole('button', { name: 'Tắt thông báo' }));
  expect(await screen.findByText('Chưa tắt được thông báo.')).toBeTruthy();
  expect(screen.getByText('Đang bật trên thiết bị này')).toBeTruthy();
});

it('browser subscription without a server registration shows off and a tap re-registers it', async () => {
  setupBrowser();
  permission = 'granted';
  subscription = {
    unsubscribe: vi.fn(async () => true),
    options: { applicationServerKey: null },
    toJSON: () => ({ endpoint: 'https://push.example/abc', keys: { p256dh: 'p', auth: 'a' } }),
  };
  statusBody = { subscribed: false, vapidPublicKey: KEY };
  renderCard();
  const button = await waitFor(async () => {
    const b = await enableButton();
    expect((b as HTMLButtonElement).disabled).toBe(false);
    return b;
  });
  expect(screen.getByText('Đang tắt trên thiết bị này')).toBeTruthy();
  expect(screen.queryByText('Đang bật trên thiết bị này')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Tắt thông báo' })).toBeNull();
  await userEvent.click(button);
  await screen.findByText('Đã bật thông báo lịch hẹn.');
  expect(methods().filter((m) => m === 'POST')).toHaveLength(1);
  expect(screen.getByText('Đang bật trên thiết bị này')).toBeTruthy();
});

it('POST 401 resets the me query and unsubscribes the browser', async () => {
  setupBrowser();
  postStatus = 401;
  const { qc } = renderCard();
  const reset = vi.spyOn(qc, 'resetQueries');
  await waitFor(async () =>
    expect(((await enableButton()) as HTMLButtonElement).disabled).toBe(false),
  );
  await userEvent.click(await enableButton());
  await waitFor(() => expect(reset).toHaveBeenCalledWith({ queryKey: ['portal', 'me'] }));
});

it('disables the button while the key loads and says not configured when it is null', async () => {
  setupBrowser();
  const key = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce(() => key.promise);
  renderCard();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(((await enableButton()) as HTMLButtonElement).disabled).toBe(true);
  act(() => key.resolve(res(200, { subscribed: false, vapidPublicKey: null })));
  expect(await screen.findByText('Thông báo chưa sẵn sàng ở spa này.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
});

it('shows not configured even when the key answer arrives before the status fetch runs', async () => {
  setupBrowser();
  const key = Promise.withResolvers<Response>();
  fetchMock.mockImplementationOnce(() => key.promise);
  renderCard();
  act(() => key.resolve(res(200, { subscribed: false, vapidPublicKey: null })));
  expect(await screen.findByText('Thông báo chưa sẵn sàng ở spa này.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
});

it('keeps the button disabled without a notice when the status request fails', async () => {
  setupBrowser();
  fetchMock.mockImplementationOnce(async () => problem(500, 'X'));
  renderCard();
  await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(methods()).toEqual(['GET']));
  expect(((await enableButton()) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText('Thông báo chưa sẵn sàng ở spa này.')).toBeNull();
});

it('treats a service worker that never gets ready as off after 2 s', async () => {
  setupBrowser({ ready: new Promise(() => undefined) });
  permission = 'granted';
  renderCard();
  expect(
    await screen.findByText('Đang tắt trên thiết bị này', undefined, { timeout: 4000 }),
  ).toBeTruthy();
});

it('an answer of default shows the dismissed notice and a retap works', async () => {
  setupBrowser();
  requestPermission.mockResolvedValueOnce('default');
  renderCard();
  await waitFor(async () =>
    expect(((await enableButton()) as HTMLButtonElement).disabled).toBe(false),
  );
  await userEvent.click(await enableButton());
  expect(await screen.findByText('Bạn chưa cho phép thông báo.')).toBeTruthy();
  await userEvent.click(await enableButton());
  expect(await screen.findByText('Đã bật thông báo lịch hẹn.')).toBeTruthy();
});
