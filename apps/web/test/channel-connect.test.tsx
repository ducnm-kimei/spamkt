// @vitest-environment jsdom
// S2-16c: connecting a branch's Zalo with a live QR. The API is a scripted fetch (the QR answers
// carry a `Date` header: expiry is measured on the server clock); the realtime hooks are stand-ins.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChannelPage } from '../components/channel/channel-page';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

// The realtime stand-in keeps the latest handler per event, so a test can emit one.
const realtime = vi.hoisted(() => new Map<string, (payload: unknown) => void>());
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: (event: string, handler: (payload: unknown) => void) =>
    void realtime.set(event, handler),
}));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  realtime.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'channel.view': ALL, 'channel.connect': ALL },
};
const manager = {
  ...managerMe,
  permissions: {
    ...managerMe.permissions,
    'channel.view': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
};
const IMAGE = 'iVBORw0KGgo' + 'A'.repeat(32);
const NEW = uid(60);
const account = (id: string, branchId: string, over: Record<string, unknown> = {}) => ({
  id,
  branchId,
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastConnectedAt: null,
  displayName: 'Spa Hoa Mai Q1',
  createdAt: '2026-11-01T00:00:00.000Z',
  ...over,
});
const healthItem = {
  id: uid(41),
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  displayName: 'Spa Hoa Mai Q1',
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastEventAt: null,
  lastProbeAt: null,
  lastConnectedAt: null,
  drops24h: 0,
  unconfirmed: false,
};

/** A QR answer dated by the server clock `serverNow` (device clock unless skewed). */
function qrAnswer(over: Record<string, unknown>, serverNow = Date.now()) {
  return new Response(
    JSON.stringify({ id: NEW, sessionState: 'qr_required', statusReason: null, qr: null, ...over }),
    {
      status: 200,
      headers: { 'Content-Type': 'application/json', Date: new Date(serverNow).toUTCString() },
    },
  );
}
const image = (lifeMs: number, serverNow = Date.now()) => ({
  image: IMAGE,
  expiresAt: new Date(serverNow + lifeMs).toISOString(),
});

let qrRoute: () => Response;
let postRoute: () => Response | Promise<Response>;
let connected: boolean;
/** What POST …/rescan answers: the account unchanged (the gateway acts on the command later). */
let rescanReason: string | null;
let rescanOverride: (() => Response) | null;
beforeEach(() => {
  rescanReason = null;
  rescanOverride = null;
  qrRoute = () => qrAnswer({ qr: image(100_000) });
  postRoute = () =>
    json(account(NEW, uid(4), { sessionState: 'qr_required', displayName: null }), 201);
  connected = false;
});

function routes(me: unknown) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/channel-accounts/health')
      return json({ items: [healthItem], nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
    if (c.path === '/branches')
      return json({
        items: [
          { id: uid(2), name: 'Cơ sở Q1', address: null, phone: null, status: 'active' },
          { id: uid(4), name: 'Cơ sở Q3', address: null, phone: null, status: 'active' },
        ],
        nextCursor: null,
      });
    if (c.path === '/channel-accounts' && c.method === 'GET')
      return json({
        items: [
          account(uid(41), uid(2)),
          ...(connected ? [account(NEW, uid(4), { displayName: 'Spa Hoa Mai Q3' })] : []),
        ],
        nextCursor: null,
      });
    if (c.path === '/channel-accounts/branch-links') return json({ items: [], nextCursor: null });
    if (c.path === '/channel-accounts' && c.method === 'POST') return postRoute();
    if (c.path === `/channel-accounts/${NEW}/qr`) return qrRoute();
    if (c.path === `/channel-accounts/${NEW}/rescan` && rescanOverride) return rescanOverride();
    if (c.path === `/channel-accounts/${NEW}/rescan`)
      return json(
        account(NEW, uid(4), { sessionState: 'qr_required', statusReason: rescanReason }),
      );
    return undefined;
  };
}

const firstOf = <T,>(items: T[]): T => {
  const item = items[0];
  if (item === undefined) throw new Error('nothing found');
  return item;
};
const CONNECT_Q3 = 'Kết nối bằng QR cho Cơ sở Q3';
const dialog = () => screen.findByRole('dialog', { name: 'Kết nối Zalo cho cơ sở Cơ sở Q3' });
const qrCalls = (calls: Call[]) => calls.filter((c) => c.path === `/channel-accounts/${NEW}/qr`);

async function showQr(user: ReturnType<typeof userEvent.setup>) {
  await user.click(firstOf(await screen.findAllByRole('button', { name: CONNECT_Q3 })));
  const box = await dialog();
  await user.click(within(box).getByRole('button', { name: 'Hiện mã QR' }));
  return box;
}

describe('connecting a branch', () => {
  it('offers [Kết nối] to the owner on a branch without an account only, never to a manager', async () => {
    mockApi(routes(owner));
    const view = renderScreen(<ChannelPage />);
    expect((await screen.findAllByRole('button', { name: CONNECT_Q3 })).length).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button', { name: 'Kết nối bằng QR cho Cơ sở Q1' })).toHaveLength(
      0,
    );
    view.unmount();

    mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    await screen.findByRole('list', { name: 'Kết nối Zalo theo cơ sở' });
    expect(screen.queryAllByRole('button', { name: /^Kết nối/ })).toHaveLength(0);
  });

  it('shows the reminders, creates the account once and draws the QR', async () => {
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await user.click(firstOf(await screen.findAllByRole('button', { name: CONNECT_Q3 })));
    const box = await dialog();
    expect(within(box).getByText('Lịch sử chat chỉ có từ lúc kết nối.')).toBeTruthy();
    expect(
      within(box).getByText(
        'Không mở Zalo Web bằng tài khoản này (Zalo PC và điện thoại dùng bình thường).',
      ),
    ).toBeTruthy();
    expect(
      within(box).getByText(
        'Dùng tài khoản Zalo của cơ sở, không dùng Zalo cá nhân của nhân viên.',
      ),
    ).toBeTruthy();
    await user.click(within(box).getByRole('button', { name: 'Hiện mã QR' }));
    const img = await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
    expect(img.getAttribute('src')?.startsWith('data:image/png;base64,iVBORw0KGgo')).toBe(true);
    expect(within(box).getByText('Đang chờ quét…')).toBeTruthy();
    const posts = calls.filter((c) => c.method === 'POST' && c.path === '/channel-accounts');
    expect(posts).toEqual([expect.objectContaining({ body: { branchId: uid(4) } })]);
  });

  it('follows the QR to connecting, then connected with the Zalo name, then stops polling', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    qrRoute = () => {
      n += 1;
      if (n === 1) return qrAnswer({ qr: image(100_000) });
      if (n === 2) return qrAnswer({ sessionState: 'connecting' });
      connected = true;
      return qrAnswer({ sessionState: 'connected' });
    };
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    const box = await showQr(user);
    await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await within(box).findByText('Đang kết nối…')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await within(box).findByText('Đã kết nối')).toBeTruthy();
    expect(await within(box).findByText('Tài khoản: Spa Hoa Mai Q3')).toBeTruthy();
    expect(within(box).queryByRole('img')).toBeNull();
    const seen = qrCalls(calls).length;
    await act(() => vi.advanceTimersByTimeAsync(6_000));
    expect(qrCalls(calls)).toHaveLength(seen);
    await user.click(within(box).getByRole('button', { name: 'Xong' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('offers a new code when the QR expired, through POST …/rescan with an empty body', async () => {
    qrRoute = () => qrAnswer({ statusReason: 'qr_expired' });
    rescanReason = 'qr_expired';
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    const box = await showQr(user);
    expect(await within(box).findByText('Mã QR đã hết hạn')).toBeTruthy();
    await user.click(within(box).getByRole('button', { name: 'Tạo mã mới' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === `/channel-accounts/${NEW}/rescan`)).toEqual([
        expect.objectContaining({ method: 'POST', body: {} }),
      ]),
    );
  });

  it('ignores the old "expired" answers after [Tạo mã mới] until the new code comes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let rescanned = false;
    let after = 0;
    qrRoute = () => {
      if (!rescanned) return qrAnswer({ statusReason: 'qr_expired' });
      after += 1;
      return after <= 2
        ? qrAnswer({ statusReason: 'qr_expired' })
        : qrAnswer({ qr: image(100_000) });
    };
    rescanReason = 'qr_expired';
    const calls = mockApi((c) => {
      if (c.path === `/channel-accounts/${NEW}/rescan`) rescanned = true;
      return routes(owner)(c);
    });
    renderScreen(<ChannelPage />);
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    const box = await showQr(user);
    await user.click(await within(box).findByRole('button', { name: 'Tạo mã mới' }));
    expect(await within(box).findByText('Đang tạo mã QR…')).toBeTruthy();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(within(box).queryByText('Mã QR đã hết hạn')).toBeNull();
    expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
    expect(calls.filter((c) => c.path === `/channel-accounts/${NEW}/rescan`)).toHaveLength(1);
  });

  it('says the login was declined on the phone and offers a new code', async () => {
    qrRoute = () => qrAnswer({ statusReason: 'qr_declined' });
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const box = await showQr(userEvent.setup());
    expect(await within(box).findByText('Đã từ chối trên điện thoại')).toBeTruthy();
    expect(within(box).getByRole('button', { name: 'Tạo mã mới' })).toBeTruthy();
  });

  it('reloads the lists when the dialog is closed while the account is being created', async () => {
    let release: (response: Response) => void = () => undefined;
    postRoute = () =>
      new Promise<Response>((resolve) => {
        release = resolve;
      });
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    const box = await showQr(user);
    await user.click(within(box).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const before = calls.filter((c) => c.path === '/channel-accounts' && c.method === 'GET').length;
    release(json(account(NEW, uid(4), { sessionState: 'qr_required', displayName: null }), 201));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path === '/channel-accounts' && c.method === 'GET').length,
      ).toBeGreaterThan(before),
    );
  });

  it('never draws a code already past its expiry on the server clock', async () => {
    // The device is 10 minutes behind: by its own clock the code still has 9 minutes left.
    qrRoute = () => {
      const serverNow = Date.now() + 10 * 60_000;
      return qrAnswer({ qr: image(-5_000, serverNow) }, serverNow);
    };
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const box = await showQr(userEvent.setup());
    expect(await within(box).findByText('Đang tạo mã QR…')).toBeTruthy();
    expect(within(box).queryByRole('img')).toBeNull();
  });

  it('says the code was scanned with another Zalo account', async () => {
    qrRoute = () => qrAnswer({ statusReason: 'account_mismatch' });
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const box = await showQr(userEvent.setup());
    expect(await within(box).findByText(/Bạn vừa quét bằng tài khoản Zalo khác/)).toBeTruthy();
    expect(within(box).getByRole('button', { name: 'Quét lại' })).toBeTruthy();
  });

  it.each([
    [problem(409, 'CHANNEL_ACCOUNT_LIMIT'), 'Cơ sở đã đủ số tài khoản Zalo cho phép.'],
    [problem(403, 'FORBIDDEN'), 'Bạn không có quyền thực hiện thao tác này.'],
  ])('keeps a failed creation in the dialog (%#)', async (answer, sentence) => {
    postRoute = () => answer.clone();
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    await screen.findByRole('list', { name: 'Kết nối Zalo theo cơ sở' });
    const lists = () => calls.filter((c) => c.path === '/channel-accounts' && c.method === 'GET');
    const before = lists().length;
    const box = await showQr(userEvent.setup());
    expect(await within(box).findByText(sentence)).toBeTruthy();
    expect(within(box).queryByRole('img')).toBeNull();
    await waitFor(() => expect(lists().length).toBeGreaterThan(before)); // the list reloads
  });

  it('keeps trying when the QR store is unavailable', async () => {
    qrRoute = () => problem(503, 'SERVICE_UNAVAILABLE');
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const box = await showQr(userEvent.setup());
    expect(await within(box).findByText(/đang thử lại/)).toBeTruthy();
  });

  it('drops the QR from the cache and the page when the dialog closes', async () => {
    mockApi(routes(owner));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<ChannelPage />, client);
    const user = userEvent.setup();
    const box = await showQr(user);
    await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
    expect(client.getQueryCache().findAll({ queryKey: ['channel', 'qr'] })).toHaveLength(1);
    await user.click(within(box).getByRole('button', { name: 'Đóng' }));
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: ['channel', 'qr'] })).toHaveLength(0),
    );
    expect(document.querySelector('img')).toBeNull();
  });

  it('never writes the QR image to the console', async () => {
    const spies = (['log', 'info', 'warn', 'error'] as const).map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    const box = await showQr(user);
    await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
    await user.click(within(box).getByRole('button', { name: 'Đóng' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    for (const spy of spies)
      for (const args of spy.mock.calls)
        expect(args.map((arg) => String(arg)).join(' ')).not.toContain('iVBORw0KGgo');
  });

  describe('round 2: what the panel trusts', () => {
    const user = () => userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

    it.each(['qr_expired', 'account_mismatch', 'qr_declined'])(
      'draws a new code at once even if the account still carries %s',
      async (old) => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        let rescanned = false;
        qrRoute = () =>
          rescanned
            ? qrAnswer({ statusReason: old, qr: image(100_000) })
            : qrAnswer({ statusReason: old });
        rescanReason = old;
        mockApi((c) => {
          if (c.path === `/channel-accounts/${NEW}/rescan`) rescanned = true;
          return routes(owner)(c);
        });
        renderScreen(<ChannelPage />);
        const u = user();
        const box = await showQr(u);
        const again = old === 'account_mismatch' ? 'Quét lại' : 'Tạo mã mới';
        await u.click(await within(box).findByRole('button', { name: again }));
        expect(await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
        expect(within(box).queryByText('Mã QR đã hết hạn')).toBeNull();
        expect(within(box).queryByText(/Bạn vừa quét bằng tài khoản Zalo khác/)).toBeNull();
        expect(within(box).queryByText('Đã từ chối trên điện thoại')).toBeNull();
      },
    );

    it('shows "connecting" over a dead code, with no [Tạo mã mới] to cut the login', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let n = 0;
      qrRoute = () => {
        n += 1;
        return n === 1
          ? qrAnswer({ qr: image(1_000) })
          : qrAnswer({ sessionState: 'connecting', statusReason: 'qr_expired' });
      };
      mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(user());
      await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
      await advance(2_000);
      expect(await within(box).findByText('Đang kết nối…')).toBeTruthy();
      await advance(12_000); // past the code's expiry and its 10 s renewal grace
      expect(within(box).getByText('Đang kết nối…')).toBeTruthy();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      expect(within(box).queryByText('Mã QR đã hết hạn')).toBeNull();
    });

    it('keeps polling through a disconnection, with no [Tải lại], and draws the next code', async () => {
      // Every rescan passes through disconnected: the gateway is making a code meanwhile.
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let phase: 'code' | 'down' | 'next' = 'code';
      qrRoute = () =>
        phase === 'down'
          ? qrAnswer({ sessionState: 'disconnected' })
          : qrAnswer({ qr: image(phase === 'code' ? 100_000 : 200_000) });
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(user());
      await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
      phase = 'down';
      await advance(2_000);
      expect(await within(box).findByText('Mất kết nối, đang thử lại')).toBeTruthy();
      expect(within(box).queryByRole('button', { name: 'Tải lại' })).toBeNull();
      expect(within(box).queryByRole('img')).toBeNull();
      const seen = qrCalls(calls).length;
      await advance(4_000);
      expect(qrCalls(calls).length).toBeGreaterThan(seen); // still polling
      phase = 'next';
      await advance(2_000);
      expect(await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
      expect(within(box).queryByText('Mất kết nối, đang thử lại')).toBeNull();
    });

    it.each([
      ['connecting', 'Đang kết nối…'],
      ['disconnected', 'Mất kết nối, đang thử lại'],
    ])('offers a new code after 2 minutes stuck in %s, not before', async (stuck, label) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let phase: 'code' | 'stuck' = 'code';
      // A long-lived code: "expired" must not be what brings the button.
      qrRoute = () =>
        phase === 'code' ? qrAnswer({ qr: image(600_000) }) : qrAnswer({ sessionState: stuck });
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const u = user();
      const box = await showQr(u);
      await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
      phase = 'stuck';
      await advance(2_000);
      expect(await within(box).findByText(label)).toBeTruthy();
      await advance(114_000); // under 2 minutes since the state was first seen
      expect(within(box).getByText(label)).toBeTruthy();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      expect(within(box).queryByText(/Kết nối đang lâu bất thường/)).toBeNull();
      await advance(8_000);
      expect(
        await within(box).findByText(
          'Kết nối đang lâu bất thường. Bạn có thể tạo mã mới để quét lại.',
        ),
      ).toBeTruthy();
      expect(within(box).queryByText(label)).toBeNull();
      await u.click(within(box).getByRole('button', { name: 'Tạo mã mới' }));
      await waitFor(() =>
        expect(calls.filter((c) => c.path === `/channel-accounts/${NEW}/rescan`)).toEqual([
          expect.objectContaining({ method: 'POST', body: {} }),
        ]),
      );
      // The new command restarts the 2 minutes (the account never leaves the stuck state here).
      await advance(60_000);
      expect(within(box).queryByText(/Kết nối đang lâu bất thường/)).toBeNull();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      await advance(62_000);
      expect(await within(box).findByText(/Kết nối đang lâu bất thường/)).toBeTruthy();
      expect(within(box).getByRole('button', { name: 'Tạo mã mới' })).toBeTruthy();
    });

    it('keeps one 2-minute clock while the account flips between connecting and disconnected', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let phase: 'code' | 'connecting' | 'disconnected' = 'code';
      qrRoute = () =>
        phase === 'code' ? qrAnswer({ qr: image(600_000) }) : qrAnswer({ sessionState: phase });
      mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(user());
      await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
      phase = 'connecting';
      await advance(2_000);
      expect(await within(box).findByText('Đang kết nối…')).toBeTruthy();
      for (const next of ['disconnected', 'connecting', 'disconnected'] as const) {
        await advance(28_000);
        phase = next;
        await advance(2_000);
        expect(within(box).queryByText(/Kết nối đang lâu bất thường/)).toBeNull();
      }
      phase = 'connecting'; // ~92 s in the stuck states so far
      await advance(24_000); // ~116 s
      expect(within(box).queryByText(/Kết nối đang lâu bất thường/)).toBeNull();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      await advance(8_000); // ~124 s
      expect(await within(box).findByText(/Kết nối đang lâu bất thường/)).toBeTruthy();
      expect(within(box).getByRole('button', { name: 'Tạo mã mới' })).toBeTruthy();
    });

    it('offers no rescan for a blocked account, only a pointer to support', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      qrRoute = () =>
        qrAnswer({ sessionState: 'blocked', statusReason: 'restart_budget_exhausted' });
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(user());
      expect(await within(box).findByText(/Liên hệ hỗ trợ/)).toBeTruthy();
      expect(within(box).getByText('Đã dừng, cần quét lại')).toBeTruthy();
      expect(
        within(box)
          .queryAllByRole('button')
          .map((b) => b.getAttribute('aria-label') ?? b.textContent),
      ).toEqual(['Đóng']);
      const seen = qrCalls(calls).length;
      await advance(6_000);
      expect(qrCalls(calls)).toHaveLength(seen); // a blocked account is not polled
    });

    it('stops asking after 3 failures in a row and offers a reload', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      qrRoute = () => problem(404, 'NOT_FOUND');
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const u = user();
      const box = await showQr(u);
      await advance(2_000);
      await advance(2_000);
      expect(await within(box).findByText(/Đã ngừng hỏi mã QR/)).toBeTruthy();
      expect(within(box).getByText(/Không tìm thấy tài khoản Zalo này/)).toBeTruthy();
      expect(qrCalls(calls)).toHaveLength(3);
      await advance(10_000);
      expect(qrCalls(calls)).toHaveLength(3);
      await u.click(within(box).getByRole('button', { name: 'Tải lại' }));
      await waitFor(() => expect(qrCalls(calls)).toHaveLength(4));
    });

    it('asks for a confirmation when a new code would cut a session that just went live', async () => {
      qrRoute = () => qrAnswer({ statusReason: 'qr_expired' });
      rescanOverride = () => problem(409, 'CHANNEL_RESCAN_CONFIRM_REQUIRED');
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const u = userEvent.setup();
      const box = await showQr(u);
      await u.click(await within(box).findByRole('button', { name: 'Tạo mã mới' }));
      expect(await within(box).findByText(/Quét lại sẽ ngắt phiên hiện tại/)).toBeTruthy();
      rescanOverride = null;
      await u.click(within(box).getByRole('button', { name: 'Ngắt và quét lại' }));
      await waitFor(() =>
        expect(
          calls.filter((c) => c.path === `/channel-accounts/${NEW}/rescan`).map((c) => c.body),
        ).toEqual([{}, { confirm: true }]),
      );
    });
  });
  describe('S2-21b: qr_required with no code and no reason', () => {
    const user = () => userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
    const rescans = (calls: Call[]) =>
      calls.filter((c) => c.path === `/channel-accounts/${NEW}/rescan`);

    it('says the code is being made for 1 minute, then offers a new one', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // The attempt started elsewhere: the first qr_required answer settles it.
      postRoute = () =>
        json(account(NEW, uid(4), { sessionState: 'disconnected', displayName: null }), 201);
      qrRoute = () => qrAnswer({});
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const u = user();
      const box = await showQr(u);
      expect(await within(box).findByText('Đang tạo mã QR…')).toBeTruthy();
      await advance(54_000);
      expect(within(box).getByText('Đang tạo mã QR…')).toBeTruthy();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      await advance(8_000);
      expect(await within(box).findByText(/Chưa nhận được mã QR/)).toBeTruthy();
      expect(within(box).queryByText('Mã QR đã hết hạn')).toBeNull();
      await u.click(within(box).getByRole('button', { name: 'Tạo mã mới' }));
      await waitFor(() =>
        expect(rescans(calls)).toEqual([expect.objectContaining({ method: 'POST', body: {} })]),
      );
    });

    it('confirms, not "expired", once a drawn code goes before its expiry, then connects', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let phase: 'code' | 'gone' | 'connected' = 'code';
      qrRoute = () => {
        if (phase === 'code') return qrAnswer({ qr: image(20_000) });
        if (phase === 'gone') return qrAnswer({});
        connected = true;
        return qrAnswer({ sessionState: 'connected' });
      };
      mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(user());
      expect(await within(box).findByText('Đang chờ quét…')).toBeTruthy();
      expect(within(box).getByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
      phase = 'gone';
      await advance(2_000);
      expect(await within(box).findByText('Đang xác nhận kết nối…')).toBeTruthy();
      expect(within(box).getByText(/xác nhận đăng nhập trên điện thoại/)).toBeTruthy();
      expect(within(box).queryByRole('img')).toBeNull();
      await advance(40_000); // well past the code's expiry and its 10 s renewal grace
      expect(within(box).getByText('Đang xác nhận kết nối…')).toBeTruthy();
      expect(within(box).queryByText('Mã QR đã hết hạn')).toBeNull();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      phase = 'connected';
      await advance(2_000);
      expect(await within(box).findByText('Đã kết nối')).toBeTruthy();
      expect(await within(box).findByText('Tài khoản: Spa Hoa Mai Q3')).toBeTruthy();
    });

    it('offers a new code after 2 minutes of confirming, not before', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      let phase: 'code' | 'gone' = 'code';
      qrRoute = () => (phase === 'code' ? qrAnswer({ qr: image(100_000) }) : qrAnswer({}));
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const u = user();
      const box = await showQr(u);
      await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
      phase = 'gone';
      await advance(2_000);
      expect(await within(box).findByText('Đang xác nhận kết nối…')).toBeTruthy();
      await advance(114_000);
      expect(within(box).getByText('Đang xác nhận kết nối…')).toBeTruthy();
      expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
      await advance(8_000);
      expect(await within(box).findByText(/Chưa xác nhận được kết nối/)).toBeTruthy();
      expect(within(box).queryByText('Mã QR đã hết hạn')).toBeNull();
      await u.click(within(box).getByRole('button', { name: 'Tạo mã mới' }));
      await waitFor(() => expect(rescans(calls)).toHaveLength(1));
    });

    it('says "expired" when a drawn code outlived its expiry with no replacement', async () => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      // The code stays until its expiry (the gateway clears it then), and no new one comes.
      let code: ReturnType<typeof image> | null = null;
      qrRoute = () => {
        code ??= image(3_000);
        return qrAnswer({ qr: Date.now() < Date.parse(code.expiresAt) ? code : null });
      };
      mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(user());
      await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' });
      await advance(4_000);
      expect(within(box).queryByText('Đang xác nhận kết nối…')).toBeNull();
      await advance(10_000);
      expect(await within(box).findByText('Mã QR đã hết hạn')).toBeTruthy();
      expect(within(box).getByRole('button', { name: 'Tạo mã mới' })).toBeTruthy();
    });

    it('reloads the QR at once on channel.status_changed for this account', async () => {
      qrRoute = () => qrAnswer({});
      const calls = mockApi(routes(owner));
      renderScreen(<ChannelPage />);
      const box = await showQr(userEvent.setup());
      expect(await within(box).findByText('Đang tạo mã QR…')).toBeTruthy();
      const emit = realtime.get('channel.status_changed');
      expect(emit).toBeTypeOf('function');
      const seen = qrCalls(calls).length;
      connected = true;
      qrRoute = () => qrAnswer({ sessionState: 'connected' });
      act(() => emit?.({ channelAccountId: uid(99), status: 'ok' }));
      act(() => emit?.({ channelAccountId: NEW, status: 'ok' }));
      expect(await within(box).findByText('Đã kết nối')).toBeTruthy();
      expect(qrCalls(calls).length).toBeGreaterThan(seen); // within 1 s: before the next 2 s poll
    });
  });
});
