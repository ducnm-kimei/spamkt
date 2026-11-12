// @vitest-environment jsdom
// S3-19e (US-PUSH-01; brainstorm §3.5; invariants 7, 10): the "Bật thông báo" dialog after sign-in.
// The API is a scripted fetch (mockApi); Notification, PushManager and the service worker are fakes
// and no push service is ever reached.
import { createECDH, randomBytes } from 'node:crypto';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PushGuide } from '../components/push/push-guide';
import { PushOnboarding } from '../components/push/push-onboarding';
import {
  ONBOARDING_STORAGE_KEY,
  readDismissed,
  shouldAutoShow,
  writeDismissed,
} from '../lib/push/onboarding';
import type { OnboardingScreen } from '../lib/push-support';
import { json, mockApi, polyfillDialog, renderScreen, uid } from './helpers/api-harness';

let pathname = '/';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => pathname,
  useSearchParams: () => new URLSearchParams(''),
}));

const publicKeyOf = () => createECDH('prime256v1').generateKeys('base64url');
const VAPID = publicKeyOf();

const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Safari/604.1';
const WINDOWS = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/126.0 Safari/537.36';

const device = (current: boolean) => ({
  id: uid(7),
  platform: 'android',
  deviceLabel: 'Chrome trên Android',
  createdAt: '2026-11-01T00:00:00.000Z',
  lastSuccessAt: null,
  current,
});

interface Setup {
  ua?: string;
  standalone?: boolean;
  permission?: NotificationPermission;
  answer?: NotificationPermission;
  worker?: boolean;
  secure?: boolean;
  devices?: ReturnType<typeof device>[];
  vapidPublicKey?: string | null;
  subscribeStatus?: number;
}

/** Fakes the browser and scripts the API; returns the spies. */
function setup(options: Setup = {}) {
  const Notification = {
    permission: options.permission ?? 'default',
    requestPermission: vi.fn(async () => {
      Notification.permission = options.answer ?? 'granted';
      return Notification.permission;
    }),
  };
  const subscription = {
    options: {},
    toJSON: () => ({
      endpoint: `https://fcm.googleapis.com/fcm/send/${randomBytes(8).toString('hex')}`,
      expirationTime: null,
      keys: { p256dh: publicKeyOf(), auth: randomBytes(16).toString('base64url') },
    }),
  };
  const pushManager = {
    getSubscription: vi.fn(async () => null),
    subscribe: vi.fn(async () => subscription),
  };
  vi.stubGlobal('Notification', Notification);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('isSecureContext', options.secure ?? true);
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: options.ua ?? ANDROID,
  });
  if (options.standalone) {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
  }
  if (options.worker !== false) {
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: { ready: Promise.resolve({ pushManager }) },
    });
  }
  let enabled = false;
  const calls = mockApi((call) => {
    if (call.path === '/push/subscriptions' && call.method === 'POST') {
      if (options.subscribeStatus && options.subscribeStatus >= 400) {
        return new Response(null, { status: options.subscribeStatus });
      }
      enabled = true;
      return json(device(true));
    }
    if (call.path === '/push/subscriptions') {
      return json({
        items: enabled ? [device(true)] : (options.devices ?? []),
        vapidPublicKey: options.vapidPublicKey === undefined ? VAPID : options.vapidPublicKey,
      });
    }
    return json({});
  });
  return { Notification, pushManager, calls };
}

const dialog = () => screen.findByRole('dialog');
const button = (scope: HTMLElement, name: string) => within(scope).getByRole('button', { name });

/** Waits until the device list was read and everything settled; the dialog must not be there. */
async function expectNoDialog(calls: { method: string; path: string }[]) {
  await waitFor(() =>
    expect(calls.filter((c) => c.method === 'GET' && c.path === '/push/subscriptions')).not.toEqual(
      [],
    ),
  );
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
}

beforeEach(() => {
  polyfillDialog();
  pathname = '/';
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of ['serviceWorker', 'standalone', 'userAgent']) {
    Reflect.deleteProperty(navigator, key);
  }
});

const SCREENS: [OnboardingScreen, Setup, title: string, buttons: string[], absent?: string][] = [
  ['android', { ua: ANDROID }, 'Bật thông báo', ['Bật thông báo', 'Để sau']],
  [
    'ios_install',
    { ua: IPHONE },
    'Cài app lên Màn hình chính',
    ['Đã hiểu', 'Để sau'],
    'Bật thông báo',
  ],
  [
    'ios_installed',
    { ua: IPHONE, standalone: true },
    'Bật thông báo trên iPhone',
    ['Bật thông báo', 'Để sau'],
  ],
  ['desktop', { ua: WINDOWS }, 'Bật thông báo trên máy tính', ['Bật thông báo', 'Để sau']],
  [
    'denied',
    { ua: ANDROID, permission: 'denied' },
    'Thông báo đang bị chặn',
    ['Kiểm tra lại', 'Để sau'],
    'Bật thông báo',
  ],
  [
    'unsupported',
    { ua: ANDROID, worker: false },
    'Chưa nhận được thông báo',
    ['Đóng'],
    'Bật thông báo',
  ],
  [
    'insecure',
    { ua: ANDROID, secure: false },
    'Chưa nhận được thông báo',
    ['Đóng'],
    'Bật thông báo',
  ],
];

describe('PushOnboarding screens', () => {
  it.each(SCREENS)(
    '%s: the right title and buttons, no prompt',
    async (_screen, opts, title, buttons, absent) => {
      const { Notification } = setup(opts);
      renderScreen(<PushOnboarding />);
      const box = await dialog();
      expect(within(box).getByRole('heading', { name: title })).toBeTruthy();
      for (const name of buttons) {
        expect(within(box).getAllByRole('button', { name }).length).toBeGreaterThan(0);
      }
      if (absent) expect(within(box).queryByRole('button', { name: absent })).toBeNull();
      expect(Notification.requestPermission).not.toHaveBeenCalled();
    },
  );

  it('ios_install shows three numbered steps and the battery warning', async () => {
    setup({ ua: IPHONE });
    renderScreen(<PushOnboarding />);
    const box = await dialog();
    expect(within(box).getAllByRole('listitem')).toHaveLength(3);
    expect(within(box).getByText(/iPhone có thể báo trễ khi tiết kiệm pin/)).toBeTruthy();
  });

  it('the insecure screen says the page does not run on HTTPS', async () => {
    setup({ secure: false });
    renderScreen(<PushOnboarding />);
    expect(within(await dialog()).getByText(/Trang chưa chạy HTTPS\./)).toBeTruthy();
  });

  it('closing with "Đóng" on the unsupported screen is remembered', async () => {
    setup({ worker: false });
    renderScreen(<PushOnboarding />);
    const box = await dialog();
    const buttons = within(box).getAllByRole('button', { name: 'Đóng' });
    fireEvent.click(buttons[buttons.length - 1]!);
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe('later');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('PushOnboarding actions', () => {
  it('"Bật thông báo" asks for permission inside the click, subscribes, closes and toasts', async () => {
    const { Notification, calls } = setup();
    renderScreen(<PushOnboarding />);
    const box = await dialog();
    fireEvent.click(button(box, 'Bật thông báo'));
    // Synchronously in the tap, before any await (iOS).
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1);
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'POST' && c.path === '/push/subscriptions'),
      ).toHaveLength(1),
    );
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Đã bật thông báo')).toBeTruthy();
  });

  it('a refused prompt switches to the blocked screen', async () => {
    const { Notification } = setup({ answer: 'denied' });
    renderScreen(<PushOnboarding />);
    fireEvent.click(button(await dialog(), 'Bật thông báo'));
    expect(await screen.findByRole('heading', { name: 'Thông báo đang bị chặn' })).toBeTruthy();
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1);
  });

  it('"Kiểm tra lại" reads the permission again and never asks', async () => {
    const { Notification } = setup({ permission: 'denied' });
    renderScreen(<PushOnboarding />);
    const box = await dialog();
    expect(within(box).getByRole('heading', { name: 'Thông báo đang bị chặn' })).toBeTruthy();
    Notification.permission = 'default';
    fireEvent.click(button(box, 'Kiểm tra lại'));
    expect(await screen.findByRole('button', { name: 'Bật thông báo' })).toBeTruthy();
    expect(Notification.requestPermission).not.toHaveBeenCalled();
  });

  it('a failed registration says so with a retry, and shows no detail', async () => {
    setup({ subscribeStatus: 500 });
    renderScreen(<PushOnboarding />);
    fireEvent.click(button(await dialog(), 'Bật thông báo'));
    expect(await screen.findByText('Chưa bật được thông báo.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/fcm\.googleapis|https:\/\//);
  });

  it('"Để sau" is remembered per device and the dialog does not come back', async () => {
    const { calls } = setup();
    const first = renderScreen(<PushOnboarding />);
    fireEvent.click(button(await dialog(), 'Để sau'));
    expect(localStorage.getItem(ONBOARDING_STORAGE_KEY)).toBe('later');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    first.unmount();
    renderScreen(<PushOnboarding />);
    await expectNoDialog(calls);
  });
});

describe('PushOnboarding stays away', () => {
  it('when this device already has a subscription', async () => {
    const { calls } = setup({ devices: [device(true)] });
    renderScreen(<PushOnboarding />);
    await expectNoDialog(calls);
  });

  it('when the server has no VAPID key', async () => {
    const { calls } = setup({ vapidPublicKey: null });
    renderScreen(<PushOnboarding />);
    await expectNoDialog(calls);
  });

  it('on the notification settings page', async () => {
    pathname = '/cai-dat/thong-bao';
    const { calls } = setup();
    renderScreen(<PushOnboarding />);
    await expectNoDialog(calls);
  });

  it('keeps working when reading localStorage throws (treated as not dismissed)', async () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked');
    });
    setup();
    renderScreen(<PushOnboarding />);
    expect(await dialog()).toBeTruthy();
  });
});

describe('PushGuide', () => {
  it('calls onEnable directly from the click', () => {
    const onEnable = vi.fn();
    renderScreen(
      <PushGuide screen="android" pending={false} onEnable={onEnable} onRecheck={vi.fn()} />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Bật thông báo' }));
    expect(onEnable).toHaveBeenCalledTimes(1);
  });

  it('shows "Đang bật…" disabled when pending', () => {
    renderScreen(<PushGuide screen="desktop" pending onEnable={vi.fn()} onRecheck={vi.fn()} />);
    const pending = screen.getByRole('button', { name: 'Đang bật…' });
    expect(
      pending.hasAttribute('disabled') || pending.getAttribute('aria-disabled') === 'true',
    ).toBe(true);
  });

  it('the blocked screen explains Android, iPhone and desktop', () => {
    const onRecheck = vi.fn();
    renderScreen(
      <PushGuide screen="denied" pending={false} onEnable={vi.fn()} onRecheck={onRecheck} />,
    );
    expect(screen.getByText(/Android/)).toBeTruthy();
    expect(screen.getByText(/iPhone/)).toBeTruthy();
    expect(screen.getByText(/Máy tính/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Kiểm tra lại' }));
    expect(onRecheck).toHaveBeenCalledTimes(1);
  });

  it('not_configured hides the enable button', () => {
    renderScreen(
      <PushGuide
        screen="android"
        pending={false}
        status="not_configured"
        onEnable={vi.fn()}
        onRecheck={vi.fn()}
      />,
    );
    expect(screen.getByText('Thông báo chưa sẵn sàng trên hệ thống này.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
  });
});

describe('readDismissed / writeDismissed', () => {
  it('round-trips the flag and swallows storage errors', () => {
    const store = new Map<string, string>();
    const storage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
    };
    expect(readDismissed(storage)).toBe(false);
    writeDismissed(storage);
    expect(store.get(ONBOARDING_STORAGE_KEY)).toBe('later');
    expect(readDismissed(storage)).toBe(true);
    const broken = {
      getItem: () => {
        throw new Error('x');
      },
      setItem: () => {
        throw new Error('x');
      },
    };
    expect(readDismissed(broken)).toBe(false);
    expect(() => writeDismissed(broken)).not.toThrow();
    expect(readDismissed(undefined)).toBe(false);
    expect(() => writeDismissed(undefined)).not.toThrow();
  });

  it('uses one fixed key', () => {
    expect(ONBOARDING_STORAGE_KEY).toBe('spamkt.push.onboarding');
  });
});

describe('shouldAutoShow', () => {
  const on = {
    authenticated: true,
    devicesLoaded: true,
    vapidPublicKey: VAPID as string | null,
    hasCurrentDevice: false,
    dismissed: false,
    pathname: '/',
  };
  it('shows when every condition holds', () => {
    expect(shouldAutoShow(on)).toBe(true);
  });
  it.each([
    ['not signed in', { authenticated: false }],
    ['devices not loaded', { devicesLoaded: false }],
    ['no VAPID key', { vapidPublicKey: null }],
    ['this device is subscribed', { hasCurrentDevice: true }],
    ['dismissed', { dismissed: true }],
    ['on the notification settings page', { pathname: '/cai-dat/thong-bao' }],
  ])('hides when %s', (_name, change) => {
    expect(shouldAutoShow({ ...on, ...change })).toBe(false);
  });
});
