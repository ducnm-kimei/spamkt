// @vitest-environment jsdom
// S3-19f (US-PUSH-02, -09; brainstorm §3.7; invariants 2, 7, 10): Settings → Thông báo, this device,
// my devices and the test push. The API is a scripted fetch (mockApi); Notification, PushManager
// and the service worker are fakes and no push service is ever reached.
import { createECDH } from 'node:crypto';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PushDeviceCard } from '../components/settings/push-device-card';
import { PushPreferencesCard } from '../components/settings/push-preferences-card';
import { PushPrivacyCard } from '../components/settings/push-privacy-card';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/cai-dat/thong-bao',
  useSearchParams: () => new URLSearchParams(''),
}));

const VAPID = createECDH('prime256v1').generateKeys('base64url');
const ANDROID = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) Chrome/126.0 Mobile Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Safari/604.1';

const device = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  platform: 'android',
  deviceLabel: 'Chrome trên Android',
  createdAt: '2026-11-01T00:00:00.000Z',
  lastSuccessAt: null,
  current: false,
  ...over,
});

interface Setup {
  ua?: string;
  permission?: NotificationPermission;
  subscribed?: boolean;
  devices?: ReturnType<typeof device>[];
  vapidPublicKey?: string | null;
  test?: () => Response;
}

function setup(options: Setup = {}) {
  const Notification = {
    permission: options.permission ?? 'default',
    requestPermission: vi.fn(() => {
      Notification.permission = 'granted';
      return Promise.resolve('granted' as NotificationPermission);
    }),
  };
  const unsubscribe = vi.fn(async () => true);
  const pushManager = {
    getSubscription: vi.fn(async () => (options.subscribed ? { unsubscribe } : null)),
    subscribe: vi.fn(async () => ({
      options: {},
      toJSON: () => ({
        endpoint: 'https://fcm.googleapis.com/fcm/send/abc',
        expirationTime: null,
        keys: {
          p256dh: createECDH('prime256v1').generateKeys('base64url'),
          auth: 'AAAAAAAAAAAAAAAAAAAAAA',
        },
      }),
    })),
  };
  vi.stubGlobal('Notification', Notification);
  vi.stubGlobal('PushManager', class {});
  vi.stubGlobal('isSecureContext', true);
  Object.defineProperty(navigator, 'userAgent', {
    configurable: true,
    value: options.ua ?? ANDROID,
  });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: { ready: Promise.resolve({ pushManager }) },
  });
  const calls = mockApi((call) => {
    if (call.path === '/push/subscriptions' && call.method === 'GET') {
      return json({
        items: options.devices ?? [],
        vapidPublicKey: options.vapidPublicKey === undefined ? VAPID : options.vapidPublicKey,
      });
    }
    if (call.path === '/push/subscriptions' && call.method === 'POST') {
      return json(device(9, { current: true }));
    }
    if (call.path === '/push/test') return options.test?.() ?? json({ status: 'accepted' });
    if (call.path === '/me') return json(managerMe);
    return undefined;
  });
  return { Notification, pushManager, unsubscribe, calls };
}

const gets = (calls: { method: string; path: string }[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === '/push/subscriptions').length;
const testButton = () => screen.getByRole('button', { name: /^Gửi thông báo thử|^Gửi lại sau/ });

beforeEach(() => {
  polyfillDialog();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  for (const key of ['serviceWorker', 'userAgent']) Reflect.deleteProperty(navigator, key);
});

describe('this device', () => {
  it('says the system is not ready and offers no enable button without a VAPID key', async () => {
    setup({ vapidPublicKey: null });
    renderScreen(<PushDeviceCard />);
    expect(await screen.findByText('Thông báo chưa sẵn sàng trên hệ thống này.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
  });

  it('shows "Đã bật" for a current device when the browser holds a subscription', async () => {
    setup({ subscribed: true, devices: [device(7, { current: true })] });
    renderScreen(<PushDeviceCard />);
    expect(await screen.findByText('Đã bật')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
  });

  it('asks for permission inside the tap, then registers the device', async () => {
    const { Notification, calls } = setup();
    renderScreen(<PushDeviceCard />);
    expect(await screen.findByText('Chưa bật')).toBeTruthy();
    expect(Notification.requestPermission).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Bật thông báo' }));
    expect(Notification.requestPermission).toHaveBeenCalledTimes(1); // synchronously, in the click
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path === '/push/subscriptions')).toBe(true),
    );
  });

  it.each([
    ['denied', ANDROID, 'Bị chặn'],
    ['default', IPHONE, 'Cần cài app'],
  ] as const)('shows the %s state with its guide folded away', async (permission, ua, badge) => {
    setup({ permission, ua });
    renderScreen(<PushDeviceCard />);
    expect(await screen.findByText(badge)).toBeTruthy();
    expect(screen.getByText('Xem hướng dẫn')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Bật thông báo' })).toBeNull();
  });

  it('shows "Không hỗ trợ" where push does not exist', async () => {
    setup();
    Reflect.deleteProperty(navigator, 'serviceWorker');
    vi.stubGlobal('PushManager', undefined);
    renderScreen(<PushDeviceCard />);
    expect(await screen.findByText('Không hỗ trợ')).toBeTruthy();
  });
});

describe('my devices', () => {
  it('lists labels, this machine and the last success in Vietnam time', async () => {
    setup({
      devices: [
        device(7, { current: true, lastSuccessAt: '2026-11-08T02:40:00Z' }),
        device(8, { platform: 'ios', deviceLabel: null }),
      ],
    });
    renderScreen(<PushDeviceCard />);
    const list = await screen.findByRole('list', { name: 'Thiết bị của tôi' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(2);
    expect(within(items[0]!).getByText(/Chrome trên Android/)).toBeTruthy();
    expect(within(items[0]!).getByText('(máy này)')).toBeTruthy();
    expect(within(items[0]!).getByText('Lần cuối nhận 08/11 09:40')).toBeTruthy();
    expect(within(items[1]!).getByText(/iPhone/)).toBeTruthy();
    expect(within(items[1]!).queryByText('(máy này)')).toBeNull();
    expect(within(items[1]!).getByText('Chưa nhận lần nào')).toBeTruthy();
  });

  it('shows the empty sentence', async () => {
    setup();
    renderScreen(<PushDeviceCard />);
    expect(await screen.findByText('Chưa có thiết bị nào nhận thông báo.')).toBeTruthy();
  });

  it('removes another device after a confirmation', async () => {
    const { calls, unsubscribe } = setup({
      devices: [device(8, { deviceLabel: 'Safari trên iPhone' })],
    });
    calls.length = 0;
    renderScreen(<PushDeviceCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Gỡ Safari trên iPhone' }));
    const dialog = await screen.findByRole('dialog');
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gỡ' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
        `/push/subscriptions/${uid(8)}`,
      ]),
    );
    expect(unsubscribe).not.toHaveBeenCalled();
  });

  it('drops this browser subscription when this machine is removed', async () => {
    const { unsubscribe } = setup({
      subscribed: true,
      devices: [device(7, { current: true })],
    });
    renderScreen(<PushDeviceCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Gỡ Chrome trên Android' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gỡ' }));
    await waitFor(() => expect(unsubscribe).toHaveBeenCalledTimes(1));
  });
});

describe('test push', () => {
  const current = [device(7, { current: true })];

  it('does not call /push/test on load and locks the button without a current device', async () => {
    const { calls } = setup({ devices: [device(8)] });
    renderScreen(<PushDeviceCard />);
    await screen.findByRole('list', { name: 'Thiết bị của tôi' });
    expect((testButton() as HTMLButtonElement).disabled).toBe(true);
    expect(calls.some((c) => c.path === '/push/test')).toBe(false);
  });

  it('sends to this device, locks for 30 s and opens again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const { calls } = setup({ subscribed: true, devices: current });
    renderScreen(<PushDeviceCard />);
    await screen.findByText('Đã bật');
    fireEvent.click(testButton());
    expect(await screen.findByText('Đã gửi, kiểm tra thông báo trên máy.')).toBeTruthy();
    expect(calls.filter((c) => c.path === '/push/test')).toEqual([
      { method: 'POST', path: '/push/test', search: '', body: { subscriptionId: uid(7) } },
    ]);
    expect(screen.getByRole('status')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Gửi lại sau 30 giây' })).toBeTruthy();
    expect(testButton().getAttribute('disabled')).not.toBeNull();
    for (let second = 0; second < 31; second += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
    }
    expect(screen.getByRole('button', { name: 'Gửi thông báo thử' })).toBeTruthy();
    expect((testButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('locks for the Retry-After seconds on a 429', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    setup({
      subscribed: true,
      devices: current,
      test: () => problem(429, 'TEST_COOLDOWN', { 'Retry-After': '12' }),
    });
    renderScreen(<PushDeviceCard />);
    await screen.findByText('Đã bật');
    fireEvent.click(testButton());
    expect(await screen.findByRole('button', { name: 'Gửi lại sau 12 giây' })).toBeTruthy();
    for (let second = 0; second < 13; second += 1) {
      await act(async () => {
        vi.advanceTimersByTime(1000);
      });
    }
    expect((testButton() as HTMLButtonElement).disabled).toBe(false);
  });

  it('says to remove and enable again on a 410 and reloads the list', async () => {
    const { calls } = setup({
      subscribed: true,
      devices: current,
      test: () => problem(410, 'PUSH_SUBSCRIPTION_EXPIRED'),
    });
    renderScreen(<PushDeviceCard />);
    await screen.findByText('Đã bật');
    const before = gets(calls);
    fireEvent.click(testButton());
    expect(
      await screen.findByText('Không gửi được tới thiết bị này. Hãy gỡ và bật lại.'),
    ).toBeTruthy();
    await waitFor(() => expect(gets(calls)).toBeGreaterThan(before));
  });
});

// S3-19g (US-PUSH-01, -07, -08; brainstorm §3; invariants 2, 3, 7): preferences, quiet hours, privacy.
describe('preferences and privacy', () => {
  const meWith = <T extends object>(base: T, permissions: Record<string, unknown>) => ({
    ...base,
    permissions,
  });
  const ALLS = { all: true, branchIds: [], assigned: false, own: false };
  const OWNER = meWith(ownerMe, { 'chat.view': ALLS, 'chat.queue': ALLS, 'tenant.settings': ALLS });
  const SALE = meWith(managerMe, {
    'chat.view': { all: false, branchIds: [], assigned: true, own: false },
  });
  const SETTINGS = {
    pushEnabled: true,
    kindsDisabled: [] as string[],
    quietEnabled: false,
    quietStart: null as string | null,
    quietEnd: null as string | null,
  };

  function prefs(options: { me?: unknown; put?: () => Response; privacy?: boolean } = {}) {
    let privacy = options.privacy ?? true;
    const calls = mockApi((call) => {
      if (call.path === '/me') return json(options.me ?? OWNER);
      if (call.path === '/push/settings' && call.method === 'GET') return json(SETTINGS);
      if (call.path === '/push/settings' && call.method === 'PUT') {
        return options.put?.() ?? json(call.body);
      }
      if (call.path === '/tenant' && call.method === 'PATCH') {
        privacy = (call.body as { pushPrivacy: boolean }).pushPrivacy;
        return json({ settings: { pushPrivacy: privacy } });
      }
      if (call.path === '/tenant') return json({ settings: { pushPrivacy: privacy } });
      return undefined;
    });
    return calls;
  }
  const puts = (calls: { method: string; path: string }[]) =>
    calls.filter((c) => c.method === 'PUT' && c.path === '/push/settings') as unknown as {
      body: Record<string, unknown>;
    }[];

  function renderPrefs() {
    renderScreen(
      <>
        <PushPreferencesCard />
        <PushPrivacyCard />
      </>,
    );
  }

  it('turns the master switch off and keeps the other fields', async () => {
    const calls = prefs();
    renderPrefs();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Nhận thông báo tin nhắn mới/ }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toEqual({ ...SETTINGS, pushEnabled: false });
  });

  it('turns one kind off', async () => {
    const calls = prefs();
    renderPrefs();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Được nhắc trong ghi chú' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body.kindsDisabled).toEqual(['mention']);
  });

  it('hides the queue kind from someone who cannot see the queue', async () => {
    prefs({ me: SALE });
    renderPrefs();
    await screen.findByRole('checkbox', { name: 'Được nhắc trong ghi chú' });
    expect(screen.queryByRole('checkbox', { name: 'Khách lạ trong hàng chờ' })).toBeNull();
  });

  it('refuses equal quiet hours before calling the API', async () => {
    const calls = prefs();
    renderPrefs();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Giờ im lặng' }));
    fireEvent.change(screen.getByLabelText('Từ'), { target: { value: '08:00' } });
    fireEvent.change(screen.getByLabelText('Đến'), { target: { value: '08:00' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu giờ im lặng' }));
    expect(await screen.findByText('Giờ bắt đầu và kết thúc phải khác nhau')).toBeTruthy();
    expect(puts(calls)).toHaveLength(0);
  });

  it('saves an overnight range and says so', async () => {
    const calls = prefs();
    renderPrefs();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Giờ im lặng' }));
    fireEvent.change(screen.getByLabelText('Từ'), { target: { value: '22:00' } });
    fireEvent.change(screen.getByLabelText('Đến'), { target: { value: '07:00' } });
    expect(screen.getByText('(qua đêm)')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu giờ im lặng' }));
    await waitFor(() => expect(puts(calls).length).toBeGreaterThan(0));
    expect(puts(calls).at(-1)!.body).toMatchObject({
      quietEnabled: true,
      quietStart: '22:00',
      quietEnd: '07:00',
    });
  });

  it('puts the switch back and says so when saving fails', async () => {
    prefs({ put: () => problem(400, 'VALIDATION_FAILED') });
    renderPrefs();
    const box = (await screen.findByRole('checkbox', {
      name: /Nhận thông báo tin nhắn mới/,
    })) as HTMLInputElement;
    fireEvent.click(box);
    expect(await screen.findByText('Không lưu được. Thử lại')).toBeTruthy();
    await waitFor(() => expect(box.checked).toBe(true));
  });

  it('lets the owner turn privacy off and updates the preview', async () => {
    const calls = prefs();
    renderPrefs();
    const preview = await screen.findByLabelText('Xem trước thông báo');
    expect(within(preview).getByText('spamkt')).toBeTruthy();
    expect(within(preview).getByText('Bạn có tin nhắn mới')).toBeTruthy();
    fireEvent.click(await screen.findByRole('checkbox', { name: /Chế độ riêng tư màn hình khóa/ }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'PATCH' && c.path === '/tenant')).toBe(true),
    );
    expect(calls.find((c) => c.method === 'PATCH')!.body).toEqual({ pushPrivacy: false });
    expect(await within(preview).findByText('Tên khách')).toBeTruthy();
    expect(within(preview).getByText('Tin nhắn mới')).toBeTruthy();
    expect(document.body.textContent).not.toContain('Ngọc Anh');
    expect(preview.textContent).not.toContain(':');
  });

  it('locks the privacy switch without tenant.settings', async () => {
    const calls = prefs({ me: SALE });
    renderPrefs();
    const box = (await screen.findByRole('checkbox', {
      name: /Chế độ riêng tư màn hình khóa/,
    })) as HTMLInputElement;
    await screen.findByText(/Chủ sở hữu quản lý/);
    expect(box.disabled).toBe(true);
    fireEvent.click(box);
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });
});
