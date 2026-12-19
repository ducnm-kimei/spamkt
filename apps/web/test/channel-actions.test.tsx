// @vitest-environment jsdom
// S2-16d: rescanning and removing a branch's Zalo (owner only). The API is a scripted fetch; the
// realtime hooks are stand-ins.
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

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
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
const ID = uid(41);
const RESCAN = `/channel-accounts/${ID}/rescan`;
const SYNC = `/channel-accounts/${ID}/sync-messages`;
const IMAGE = 'iVBORw0KGgo' + 'A'.repeat(32);

let state: string;
let removed: boolean;
let healthFails: boolean;
/** The account as the API has it (a rescan answers it unchanged: the gateway acts later). */
const accountBody = () => ({
  id: ID,
  branchId: uid(2),
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: state,
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastConnectedAt: null,
  displayName: 'Spa Hoa Mai Q1',
  createdAt: '2026-11-01T00:00:00.000Z',
});
let rescanRoute: () => Response;
let syncRoute: () => Response;
let deleteRoute: () => Response | undefined;
let qrRoute: () => Response;
beforeEach(() => {
  state = 'connected';
  removed = false;
  healthFails = false;
  rescanRoute = () => json(accountBody());
  syncRoute = () => json(accountBody());
  deleteRoute = () => {
    removed = true;
    return undefined; // 204
  };
  qrRoute = () =>
    json({
      id: ID,
      sessionState: 'qr_required',
      statusReason: null,
      qr: { image: IMAGE, expiresAt: new Date(Date.now() + 100_000).toISOString() },
    });
});

function routes(me: unknown) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    const item = {
      id: ID,
      branchId: uid(2),
      branchName: 'Cơ sở Q1',
      displayName: 'Spa Hoa Mai Q1',
      sessionState: state,
      statusReason: null,
      statusChangedAt: '2026-11-06T00:12:00.000Z',
      lastEventAt: null,
      lastProbeAt: null,
      lastConnectedAt: null,
      drops24h: 0,
      unconfirmed: false,
    };
    if (c.path === '/channel-accounts/health' && healthFails) return problem(500, 'INTERNAL_ERROR');
    if (c.path === '/channel-accounts/health')
      return json({
        items: removed ? [] : [item],
        nextCursor: null,
        asOf: '2026-11-06T02:42:00.000Z',
      });
    if (c.path === '/branches')
      return json({
        items: [{ id: uid(2), name: 'Cơ sở Q1', address: null, phone: null, status: 'active' }],
        nextCursor: null,
      });
    if (c.path === '/channel-accounts' && c.method === 'GET')
      return json({ items: removed ? [] : [accountBody()], nextCursor: null });
    if (c.path === '/channel-accounts/branch-links') return json({ items: [], nextCursor: null });
    if (c.path === RESCAN) return rescanRoute();
    if (c.path === SYNC) return syncRoute();
    if (c.path === `/channel-accounts/${ID}/qr`) return qrRoute();
    if (c.path === `/channel-accounts/${ID}` && c.method === 'DELETE') return deleteRoute();
    return undefined;
  };
}

const firstOf = <T,>(items: T[]): T => {
  const item = items[0];
  if (item === undefined) throw new Error('nothing found');
  return item;
};
const press = async (user: ReturnType<typeof userEvent.setup>, name: string) =>
  user.click(firstOf(await screen.findAllByRole('button', { name })));
const rescans = (calls: Call[]) => calls.filter((c) => c.path === RESCAN);

describe('rescan', () => {
  it('asks first when the session is live, and cuts it only on confirmation', async () => {
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Quét QR lại cho Cơ sở Q1');
    let box = await screen.findByRole('dialog', { name: 'Quét QR lại cho Cơ sở Q1?' });
    expect(within(box).getByText(/Phải quét bằng đúng tài khoản Spa Hoa Mai Q1/)).toBeTruthy();
    await user.click(within(box).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(rescans(calls)).toHaveLength(0);

    await press(user, 'Quét QR lại cho Cơ sở Q1');
    box = await screen.findByRole('dialog', { name: 'Quét QR lại cho Cơ sở Q1?' });
    await user.click(within(box).getByRole('button', { name: 'Ngắt và quét lại' }));
    await waitFor(() =>
      expect(rescans(calls)).toEqual([
        expect.objectContaining({ method: 'POST', body: { confirm: true } }),
      ]),
    );
    expect(await screen.findByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
  });

  it('asks for a new code right away when the session is not live', async () => {
    state = 'taken_over';
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    await press(userEvent.setup(), 'Quét QR lại cho Cơ sở Q1');
    expect(await screen.findByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
    expect(rescans(calls)).toEqual([expect.objectContaining({ method: 'POST', body: {} })]);
    expect(screen.queryByRole('dialog', { name: 'Quét QR lại cho Cơ sở Q1?' })).toBeNull();
  });

  it('brings the confirmation back when the server says the session is live', async () => {
    state = 'disconnected';
    rescanRoute = () => problem(409, 'CHANNEL_RESCAN_CONFIRM_REQUIRED');
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    await press(userEvent.setup(), 'Quét QR lại cho Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Quét QR lại cho Cơ sở Q1?' });
    expect(within(box).getByRole('button', { name: 'Ngắt và quét lại' })).toBeTruthy();
  });

  it('offers to remove the account from the mismatch view', async () => {
    state = 'qr_required';
    qrRoute = () =>
      json({ id: ID, sessionState: 'qr_required', statusReason: 'account_mismatch', qr: null });
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Quét QR lại cho Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Quét QR lại · Cơ sở Q1' });
    expect(await within(box).findByText(/Bạn vừa quét bằng tài khoản Zalo khác/)).toBeTruthy();
    await user.click(within(box).getByRole('button', { name: 'Gỡ tài khoản' }));
    expect(
      await screen.findByRole('dialog', { name: 'Gỡ Zalo khỏi cơ sở Cơ sở Q1?' }),
    ).toBeTruthy();
  });
});

describe('sync messages', () => {
  it('shows the phone steps first, sends one request, then tells to confirm on the phone', async () => {
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Đồng bộ tin nhắn Zalo cho Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Đồng bộ tin nhắn · Cơ sở Q1' });
    expect(
      within(box).getByText(/Mở ứng dụng Zalo trên điện thoại của tài khoản Spa Hoa Mai Q1/),
    ).toBeTruthy();
    expect(calls.filter((c) => c.path === SYNC)).toHaveLength(0);
    await user.click(within(box).getByRole('button', { name: 'Gửi yêu cầu' }));
    expect(await screen.findByRole('dialog', { name: 'Đã gửi yêu cầu' })).toBeTruthy();
    expect(calls.filter((c) => c.path === SYNC)).toEqual([
      expect.objectContaining({ method: 'POST' }),
    ]);
  });

  it('is offered only while connected, and says so when the server refuses', async () => {
    state = 'disconnected';
    mockApi(routes(owner));
    const { unmount } = renderScreen(<ChannelPage />);
    await screen.findAllByRole('button', { name: 'Quét QR lại cho Cơ sở Q1' });
    expect(screen.queryByRole('button', { name: 'Đồng bộ tin nhắn Zalo cho Cơ sở Q1' })).toBeNull();
    unmount();
    state = 'connected';
    syncRoute = () => problem(409, 'CHANNEL_SYNC_NOT_CONNECTED');
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Đồng bộ tin nhắn Zalo cho Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Đồng bộ tin nhắn · Cơ sở Q1' });
    await user.click(within(box).getByRole('button', { name: 'Gửi yêu cầu' }));
    expect(await within(box).findByText(/chưa kết nối/)).toBeTruthy();
  });
});

describe('remove', () => {
  it('needs the exact branch name, then removes and shows the branch as not connected', async () => {
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Gỡ Zalo khỏi Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Gỡ Zalo khỏi cơ sở Cơ sở Q1?' });
    expect(within(box).getByText('Tin đang chờ gửi sẽ bị hủy.')).toBeTruthy();
    const confirm = within(box).getByRole('button', { name: 'Gỡ tài khoản' }) as HTMLButtonElement;
    const field = within(box).getByLabelText('Gõ tên cơ sở để xác nhận');
    expect(confirm.disabled).toBe(true);
    for (const wrong of ['Cơ sở', 'cơ sở q1', 'Cơ sở Q7']) {
      await user.clear(field);
      await user.type(field, wrong);
      expect(confirm.disabled).toBe(true);
    }
    await user.clear(field);
    await user.type(field, '  Cơ sở Q1 ');
    expect(confirm.disabled).toBe(false);
    await user.click(confirm);
    expect(await screen.findByText('Đã gỡ Zalo khỏi cơ sở Cơ sở Q1.')).toBeTruthy();
    expect(calls.filter((c) => c.method === 'DELETE').map((c) => c.path)).toEqual([
      `/channel-accounts/${ID}`,
    ]);
    const list = screen.getByRole('list', { name: 'Kết nối Zalo theo cơ sở' });
    expect(await within(list).findByText('Chưa kết nối')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('takes a 404 as already removed: closes, says so and reloads the list', async () => {
    deleteRoute = () => {
      removed = true; // removed meanwhile elsewhere
      return problem(404, 'NOT_FOUND');
    };
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Gỡ Zalo khỏi Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Gỡ Zalo khỏi cơ sở Cơ sở Q1?' });
    await user.type(within(box).getByLabelText('Gõ tên cơ sở để xác nhận'), 'Cơ sở Q1');
    const before = calls.filter((c) => c.path === '/channel-accounts').length;
    await user.click(within(box).getByRole('button', { name: 'Gỡ tài khoản' }));
    expect(await screen.findByText('Đã gỡ Zalo khỏi cơ sở Cơ sở Q1.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/channel-accounts').length).toBeGreaterThan(before),
    );
  });

  it('accepts the name typed in another Unicode form', async () => {
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Gỡ Zalo khỏi Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Gỡ Zalo khỏi cơ sở Cơ sở Q1?' });
    const field = within(box).getByLabelText('Gõ tên cơ sở để xác nhận');
    await user.type(field, 'Cơ sở Q1'.normalize('NFD'));
    const confirm = within(box).getByRole('button', { name: 'Gỡ tài khoản' }) as HTMLButtonElement;
    expect(confirm.disabled).toBe(false);
  });
});

describe('blocked account', () => {
  it('offers no [Quét QR lại] (the gateway ignores it), only removal and a pointer to support', async () => {
    state = 'blocked';
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    expect(
      (await screen.findAllByText('Đã dừng: liên hệ hỗ trợ để mở lại.')).length,
    ).toBeGreaterThan(0);
    expect(screen.queryAllByRole('button', { name: 'Quét QR lại cho Cơ sở Q1' })).toHaveLength(0);
    expect(screen.getAllByRole('button', { name: 'Gỡ Zalo khỏi Cơ sở Q1' }).length).toBeGreaterThan(
      0,
    );
    expect(rescans(calls)).toHaveLength(0);
  });

  it('stops at "contact support" when a rescan ends on blocked', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    state = 'taken_over';
    qrRoute = () =>
      json({ id: ID, sessionState: 'blocked', statusReason: 'restart_budget_exhausted', qr: null });
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    await press(userEvent.setup(), 'Quét QR lại cho Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Quét QR lại · Cơ sở Q1' });
    expect(await within(box).findByText(/Liên hệ hỗ trợ/)).toBeTruthy();
    expect(within(box).queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(within(box).queryByRole('button', { name: 'Tạo mã mới' })).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(25_000));
    expect(within(box).queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(rescans(calls)).toHaveLength(1);
  });
});

describe('mobile', () => {
  it("keeps the owner's actions on a connected branch when the health board fails", async () => {
    healthFails = true;
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    expect(await screen.findByText('Không tải được.')).toBeTruthy();
    const cards = await screen.findByRole('list', { name: 'Kết nối Zalo theo cơ sở' });
    expect(within(cards).getByRole('button', { name: 'Quét QR lại cho Cơ sở Q1' })).toBeTruthy();
    expect(within(cards).getByRole('button', { name: 'Gỡ Zalo khỏi Cơ sở Q1' })).toBeTruthy();
    expect(within(cards).getByText('Đã kết nối')).toBeTruthy();
  });
});

describe('rescan grace (the gateway acts after the POST)', () => {
  const qrOf = (sessionState: string, withImage = false) =>
    json({
      id: ID,
      sessionState,
      statusReason: null,
      qr: withImage
        ? { image: IMAGE, expiresAt: new Date(Date.now() + 100_000).toISOString() }
        : null,
    });
  const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const qrCalls = (calls: Call[]) => calls.filter((c) => c.path === `/channel-accounts/${ID}/qr`);

  it('does not take the old connected answer for success, and draws the new code', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let n = 0;
    qrRoute = () => {
      n += 1;
      return n <= 2 ? qrOf('connected') : qrOf('qr_required', true);
    };
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    await press(user, 'Quét QR lại cho Cơ sở Q1');
    await user.click(await screen.findByRole('button', { name: 'Ngắt và quét lại' }));
    const box = await screen.findByRole('dialog', { name: 'Quét QR lại · Cơ sở Q1' });
    expect(await within(box).findByText('Đang tạo mã QR…')).toBeTruthy();
    await advance(2_000);
    expect(within(box).queryByText('Đã kết nối')).toBeNull();
    expect(within(box).queryByRole('button', { name: 'Xong' })).toBeNull();
    await advance(2_000);
    expect(await within(box).findByRole('img', { name: 'Mã QR đăng nhập Zalo' })).toBeTruthy();
    expect(qrCalls(calls).length).toBeGreaterThanOrEqual(3);
    expect(rescans(calls)).toHaveLength(1);
  });

  it('says no new code came after 20 s, never "connected", and retries once on request', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    qrRoute = () => qrOf('connected');
    let posts = 0;
    rescanRoute = () => {
      posts += 1;
      // The second try: the account is still live, the server wants a confirmation.
      return posts === 1 ? json(accountBody()) : problem(409, 'CHANNEL_RESCAN_CONFIRM_REQUIRED');
    };
    const calls = mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    await press(user, 'Quét QR lại cho Cơ sở Q1');
    await user.click(await screen.findByRole('button', { name: 'Ngắt và quét lại' }));
    const box = await screen.findByRole('dialog', { name: 'Quét QR lại · Cơ sở Q1' });
    for (let elapsed = 0; elapsed < 18_000; elapsed += 2_000) {
      await advance(2_000);
      expect(within(box).queryByText('Đã kết nối')).toBeNull();
      expect(within(box).queryByRole('button', { name: 'Thử lại' })).toBeNull();
    }
    expect(qrCalls(calls).length).toBeGreaterThanOrEqual(8); // still polling in the grace
    await advance(3_000);
    expect(await within(box).findByText('Chưa nhận được mã mới, thử lại.')).toBeTruthy();
    expect(within(box).queryByText('Đã kết nối')).toBeNull();
    expect(rescans(calls)).toHaveLength(1);
    await user.click(within(box).getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('dialog', { name: 'Quét QR lại cho Cơ sở Q1?' })).toBeTruthy();
    expect(rescans(calls)).toHaveLength(2);
  });

  it('counts a real change of state at once (here: a new code from a disconnection)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    state = 'disconnected';
    let n = 0;
    qrRoute = () => {
      n += 1;
      return n === 1 ? qrOf('disconnected') : qrOf('connecting');
    };
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup({ advanceTimers: (ms) => void vi.advanceTimersByTime(ms) });
    await press(user, 'Quét QR lại cho Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Quét QR lại · Cơ sở Q1' });
    expect(await within(box).findByText('Đang tạo mã QR…')).toBeTruthy();
    await advance(2_000);
    expect(await within(box).findByText('Đang kết nối…')).toBeTruthy();
  });
});

describe('manager', () => {
  it('sees neither rescan nor remove', async () => {
    mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    await screen.findByRole('list', { name: 'Kết nối Zalo theo cơ sở' });
    expect(screen.queryAllByRole('button', { name: /Quét QR lại|^Gỡ/ })).toHaveLength(0);
  });
});
