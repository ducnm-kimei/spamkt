// @vitest-environment jsdom
// S2-16d: rescanning and removing a branch's Zalo (owner only). The API is a scripted fetch; the
// realtime hooks are stand-ins.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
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
const IMAGE = 'iVBORw0KGgo' + 'A'.repeat(32);

let state: string;
let removed: boolean;
let rescanRoute: () => Response;
let deleteRoute: () => Response | undefined;
let qrRoute: () => Response;
beforeEach(() => {
  state = 'connected';
  removed = false;
  rescanRoute = () => json({});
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
    if (c.path === '/channel-accounts' && c.method === 'GET') {
      const account = {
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
      };
      return json({ items: removed ? [] : [account], nextCursor: null });
    }
    if (c.path === RESCAN) return rescanRoute();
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
    const list = screen.getByRole('table', { name: 'Tài khoản Zalo theo cơ sở' });
    expect(await within(list).findByText('Chưa kết nối')).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps the dialog open with the reason when the account is already gone', async () => {
    deleteRoute = () => problem(404, 'NOT_FOUND');
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    await press(user, 'Gỡ Zalo khỏi Cơ sở Q1');
    const box = await screen.findByRole('dialog', { name: 'Gỡ Zalo khỏi cơ sở Cơ sở Q1?' });
    await user.type(within(box).getByLabelText('Gõ tên cơ sở để xác nhận'), 'Cơ sở Q1');
    await user.click(within(box).getByRole('button', { name: 'Gỡ tài khoản' }));
    expect(
      await within(box).findByText('Không tìm thấy tài khoản Zalo này (có thể đã bị gỡ).'),
    ).toBeTruthy();
    expect(screen.getByRole('dialog', { name: 'Gỡ Zalo khỏi cơ sở Cơ sở Q1?' })).toBeTruthy();
  });
});

describe('manager', () => {
  it('sees neither rescan nor remove', async () => {
    mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    await screen.findByRole('table', { name: 'Sức khỏe kết nối' });
    expect(screen.queryAllByRole('button', { name: /Quét QR lại|^Gỡ/ })).toHaveLength(0);
  });
});
