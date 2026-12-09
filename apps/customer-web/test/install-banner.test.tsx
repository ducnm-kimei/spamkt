// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi, type Mock } from 'vitest';
import {
  InstallBanner,
  InstallPromptListener,
  installPromptStore,
} from '../components/install-banner';
import { PublicHome } from '../components/public-home';
import { DISMISS_MS, INSTALL_DISMISS_KEY } from '../lib/install';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

const NOW = 1_800_000_000_000;
const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID_ZALO =
  'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36 Zalo android/12345';

let requestPermission: Mock<() => Promise<NotificationPermission>>;

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(NOW);
  requestPermission = vi.fn<() => Promise<NotificationPermission>>().mockResolvedValue('default');
  vi.stubGlobal('Notification', { permission: 'default', requestPermission });
});

afterEach(() => {
  // No install path ever asks for notification permission.
  expect(requestPermission).not.toHaveBeenCalled();
  cleanup();
  act(() => installPromptStore.reset());
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function fakePrompt(outcome: 'accepted' | 'dismissed') {
  const event = new Event('beforeinstallprompt', { cancelable: true });
  return Object.assign(event, {
    prompt: vi.fn(async () => undefined),
    userChoice: Promise.resolve({ outcome, platform: 'web' }),
  });
}

function firePrompt(outcome: 'accepted' | 'dismissed' = 'dismissed') {
  const event = fakePrompt(outcome);
  act(() => {
    window.dispatchEvent(event);
  });
  return event;
}

function useUserAgent(userAgent: string) {
  vi.spyOn(Navigator.prototype, 'userAgent', 'get').mockReturnValue(userAgent);
}

function renderBanner() {
  return render(
    <>
      <InstallPromptListener />
      <InstallBanner />
    </>,
  );
}

it('defers the browser prompt and installs only when "Cài app" is pressed', async () => {
  renderBanner();
  const event = firePrompt('dismissed');
  expect(event.defaultPrevented).toBe(true);
  expect(event.prompt).not.toHaveBeenCalled();
  const banner = screen.getByRole('region', { name: 'Thêm app vào màn hình chính' });
  await userEvent.click(screen.getByRole('button', { name: 'Cài app' }));
  expect(event.prompt).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(localStorage.getItem(INSTALL_DISMISS_KEY)).toBe(String(NOW)));
  expect(banner.isConnected).toBe(false);
});

it('hides after an accepted install without storing a dismissal', async () => {
  renderBanner();
  const event = firePrompt('accepted');
  await userEvent.click(screen.getByRole('button', { name: 'Cài app' }));
  expect(event.prompt).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Cài app' })).toBeNull());
  expect(localStorage.getItem(INSTALL_DISMISS_KEY)).toBeNull();
});

it('hides once the app reports it was installed', () => {
  renderBanner();
  firePrompt();
  expect(screen.getByRole('button', { name: 'Cài app' })).toBeTruthy();
  act(() => {
    window.dispatchEvent(new Event('appinstalled'));
  });
  expect(screen.queryByRole('button', { name: 'Cài app' })).toBeNull();
});

it('"Để sau" stores the time mark and keeps the banner away for seven days', async () => {
  renderBanner();
  firePrompt();
  await userEvent.click(screen.getByRole('button', { name: 'Để sau' }));
  expect(localStorage.getItem(INSTALL_DISMISS_KEY)).toBe(String(NOW));
  expect(screen.queryByRole('region')).toBeNull();

  cleanup();
  vi.mocked(Date.now).mockReturnValue(NOW + DISMISS_MS - 1);
  renderBanner();
  expect(screen.queryByRole('button', { name: 'Cài app' })).toBeNull();

  cleanup();
  vi.mocked(Date.now).mockReturnValue(NOW + DISMISS_MS);
  renderBanner();
  expect(screen.getByRole('button', { name: 'Cài app' })).toBeTruthy();
});

it('shows nothing when already opened from the home screen', () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query === '(display-mode: standalone)',
  }));
  renderBanner();
  firePrompt();
  expect(screen.queryByRole('region')).toBeNull();
});

it('shows nothing without a prompt on a browser that cannot install', () => {
  renderBanner();
  expect(screen.queryByRole('region')).toBeNull();
});

it('guides iPhone users through Share › Add to Home Screen', () => {
  useUserAgent(IPHONE_SAFARI);
  renderBanner();
  const banner = screen.getByRole('region', { name: 'Thêm app vào màn hình chính' });
  expect(banner.textContent).toContain("Bấm Chia sẻ rồi chọn 'Thêm vào MH chính'.");
  expect(banner.querySelector('svg')?.getAttribute('aria-hidden')).toBe('true');
  expect(screen.queryByRole('button', { name: 'Cài app' })).toBeNull();
});

it('asks in-app browsers to open outside and copies the customer link', async () => {
  useUserAgent(ANDROID_ZALO);
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  renderBanner();
  firePrompt();
  expect(screen.getByText('Mở bằng trình duyệt (Safari hoặc Chrome) để thêm app.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Cài app' })).toBeNull();
  await userEvent.click(screen.getByRole('button', { name: 'Sao chép link' }));
  expect(writeText).toHaveBeenCalledWith('http://localhost/khach/');
  expect(await screen.findByText('Đã sao chép')).toBeTruthy();
});

it('shows the link as text when copying fails', async () => {
  useUserAgent(ANDROID_ZALO);
  const writeText = vi.fn<(text: string) => Promise<void>>().mockRejectedValue(new Error('denied'));
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  renderBanner();
  await userEvent.click(screen.getByRole('button', { name: 'Sao chép link' }));
  expect(
    await screen.findByText('Không sao chép được. Hãy ghi lại: http://localhost/khach/'),
  ).toBeTruthy();
});

it('invites only after the home content shows', async () => {
  let resolveHome: (response: Response) => void = () => undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/portal/public/home')) {
        return new Promise<Response>((resolve) => {
          resolveHome = resolve;
        });
      }
      return new Response(JSON.stringify({ branches: [] }), {
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <PortalQueryProvider>
      <InstallPromptListener />
      <PublicHome />
    </PortalQueryProvider>,
  );
  firePrompt();
  expect(screen.getByRole('status')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Cài app' })).toBeNull();
  await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
  act(() =>
    resolveHome(
      new Response(
        JSON.stringify({
          spa: {
            displayName: 'Lavender Spa',
            intro: null,
            primaryColor: 'b6457f',
            showPrices: true,
            logoUrl: null,
            coverUrl: null,
          },
          branches: [],
          serviceGroups: [],
        }),
        { headers: { 'content-type': 'application/json' } },
      ),
    ),
  );
  expect(await screen.findByRole('button', { name: 'Cài app' })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Lavender Spa');
});
