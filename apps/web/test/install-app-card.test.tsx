// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { InstallAppCard } from '../components/settings/install-app-card';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';
import { InstallPromptListener, installPromptStore } from '../lib/install-prompt';
import { polyfillDialog } from './helpers/api-harness';

const IPHONE_SAFARI =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const ANDROID_CHROME =
  'Mozilla/5.0 (Linux; Android 14; SM-A546E) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36';
const ANDROID_ZALO = `${ANDROID_CHROME} Zalo android/12345`;

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  act(() => installPromptStore.reset());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function useUserAgent(userAgent: string) {
  vi.spyOn(Navigator.prototype, 'userAgent', 'get').mockReturnValue(userAgent);
}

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

function renderCard() {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <InstallPromptListener />
      <InstallAppCard />
    </IntlProvider>,
  );
}

describe('InstallAppCard', () => {
  it('waits for the app confirmation and only then opens the browser prompt', async () => {
    useUserAgent(ANDROID_CHROME);
    renderCard();
    const event = firePrompt('accepted');
    expect(event.defaultPrevented).toBe(true);
    expect(event.prompt).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole('button', { name: 'Cài ứng dụng' }));
    const dialog = screen.getByRole('dialog', { name: 'Cài ứng dụng lên thiết bị?' });
    expect(within(dialog).getByText(/trình duyệt sẽ hỏi thêm một lần/)).toBeTruthy();
    expect(event.prompt).not.toHaveBeenCalled();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Cài ứng dụng' }));
    await waitFor(() => expect(event.prompt).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('Ứng dụng đã được cài trên thiết bị này.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cài ứng dụng' })).toBeNull();
  });

  it('does not call the browser prompt when the user cancels', async () => {
    useUserAgent(ANDROID_CHROME);
    renderCard();
    const event = firePrompt();
    await userEvent.click(screen.getByRole('button', { name: 'Cài ứng dụng' }));
    const dialog = screen.getByRole('dialog', { name: 'Cài ứng dụng lên thiết bị?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(event.prompt).not.toHaveBeenCalled();
  });

  it('reports a dismissed browser prompt', async () => {
    useUserAgent(ANDROID_CHROME);
    renderCard();
    const event = firePrompt('dismissed');
    await userEvent.click(screen.getByRole('button', { name: 'Cài ứng dụng' }));
    await userEvent.click(
      within(screen.getByRole('dialog')).getByRole('button', { name: 'Cài ứng dụng' }),
    );
    await waitFor(() => expect(event.prompt).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/Bạn đã hủy cài đặt/)).toBeTruthy();
  });

  it('guides iPhone users through Share › Add to Home Screen', async () => {
    useUserAgent(IPHONE_SAFARI);
    renderCard();
    await userEvent.click(await screen.findByRole('button', { name: 'Cài ứng dụng' }));
    const dialog = screen.getByRole('dialog', { name: 'Cài ứng dụng trên iPhone / iPad' });
    expect(within(dialog).getAllByRole('img')).toHaveLength(3);
    expect(within(dialog).getByRole('img', { name: /nút Chia sẻ.*thanh Safari/ })).toBeTruthy();
    expect(within(dialog).getByRole('img', { name: /dòng Thêm vào Màn hình chính/ })).toBeTruthy();
    expect(within(dialog).getByRole('img', { name: /nút Thêm được tô sáng/ })).toBeTruthy();
    expect(within(dialog).getByText('Bấm nút Chia sẻ')).toBeTruthy();
    expect(within(dialog).getByText('Chọn Thêm vào Màn hình chính')).toBeTruthy();
    expect(within(dialog).getByText('Bấm Thêm để hoàn tất')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đã hiểu' }));
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens the illustrated Android manual guide when no browser prompt is available', async () => {
    useUserAgent(ANDROID_CHROME);
    renderCard();
    expect(await screen.findByText(/chưa hỗ trợ cài đặt trực tiếp/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Xem hướng dẫn chi tiết' }));
    const dialog = screen.getByRole('dialog', { name: 'Cài ứng dụng trên Android' });
    expect(within(dialog).getAllByRole('img')).toHaveLength(3);
    expect(within(dialog).getByText('Mở menu trình duyệt')).toBeTruthy();
    expect(within(dialog).getByText('Chọn Thêm vào màn hình chính')).toBeTruthy();
    expect(within(dialog).getByText('Bấm Thêm để hoàn tất')).toBeTruthy();
  });

  it('copies the link from an in-app browser', async () => {
    useUserAgent(ANDROID_ZALO);
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    renderCard();
    expect(screen.getByText(/Mở trang này bằng Safari hoặc Chrome/)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Sao chép link' }));
    expect(writeText).toHaveBeenCalledWith('http://localhost/');
    expect(await screen.findByText('Đã sao chép')).toBeTruthy();
  });

  it('explains when the browser cannot install', async () => {
    useUserAgent(ANDROID_CHROME);
    renderCard();
    expect(await screen.findByText(/chưa hỗ trợ cài đặt trực tiếp/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cài ứng dụng' })).toBeNull();
  });

  it('shows the installed state when already opened standalone', async () => {
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(display-mode: standalone)',
    }));
    renderCard();
    expect(await screen.findByText('Ứng dụng đã được cài trên thiết bị này.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Cài ứng dụng' })).toBeNull();
  });

  describe('reinstall note', () => {
    const expected = messages.settings.install.reinstallNote;
    const cases: [string, () => void][] = [
      ['iPhone Safari', () => useUserAgent(IPHONE_SAFARI)],
      [
        'Android Chrome with a prompt',
        () => {
          useUserAgent(ANDROID_CHROME);
        },
      ],
      ['Android Zalo in-app', () => useUserAgent(ANDROID_ZALO)],
      ['unsupported UA', () => useUserAgent('Mozilla/5.0 (X11; Linux x86_64) Firefox/120.0')],
    ];

    it.each(cases)('is shown for %s', async (name, arrange) => {
      arrange();
      renderCard();
      if (name.includes('prompt')) firePrompt();
      expect((await screen.findByTestId('reinstall-note')).textContent).toBe(expected);
    });

    it('is still shown once the app is installed', async () => {
      vi.stubGlobal('matchMedia', (query: string) => ({
        matches: query === '(display-mode: standalone)',
      }));
      renderCard();
      await screen.findByText('Ứng dụng đã được cài trên thiết bị này.');
      expect(screen.getByTestId('reinstall-note').textContent).toBe(expected);
    });

    it('mentions both platforms and promises no duration', () => {
      expect(expected).toContain('iPhone');
      expect(expected).toContain('Android');
      expect(expected).not.toMatch(/\d+\s*(phút|giờ|ngày)/);
    });
  });
});
