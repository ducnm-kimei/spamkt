// @vitest-environment jsdom
// S2-16b: the Kênh Zalo page (health board, the owner's branch list). The API is a scripted fetch;
// the realtime hooks are stand-ins (no socket), so a sync is fired by hand.
import { SESSION_STATES } from '@spamkt/shared';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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

const realtime = vi.hoisted(() => ({ sync: null as null | (() => void) }));
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: (_events: unknown, onSync: () => void) => {
    realtime.sync = onSync;
  },
  useRealtimeEvent: () => undefined,
}));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  realtime.sync = null;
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

const AS_OF = '2026-11-06T02:42:00.000Z'; // 09:42 in Ho Chi Minh City
const healthItem = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(40 + n),
  branchId: uid(1 + n),
  branchName: `Cơ sở Q${n}`,
  displayName: `Spa Hoa Mai Q${n}`,
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastEventAt: '2026-11-06T02:41:00.000Z',
  lastProbeAt: '2026-11-06T02:41:00.000Z',
  lastConnectedAt: '2026-11-06T00:12:00.000Z',
  drops24h: 1,
  unconfirmed: false,
  ...over,
});
const account = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(40 + n),
  branchId: uid(1 + n),
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastConnectedAt: '2026-11-06T00:12:00.000Z',
  displayName: `Spa Hoa Mai Q${n}`,
  createdAt: '2026-11-01T00:00:00.000Z',
  ...over,
});
const branch = (n: number) => ({
  id: uid(1 + n),
  name: `Cơ sở Q${n}`,
  address: null,
  phone: null,
  status: 'active',
});

function routes(
  me: unknown,
  options: {
    health?: () => Response;
    items?: unknown[];
    branches?: unknown[];
    accounts?: unknown[];
  } = {},
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/channel-accounts/health')
      return options.health
        ? options.health()
        : json({ items: options.items ?? [healthItem(1)], nextCursor: null, asOf: AS_OF });
    if (c.path === '/branches') return json({ items: options.branches ?? [], nextCursor: null });
    if (c.path === '/channel-accounts' && c.method === 'GET')
      return json({ items: options.accounts ?? [], nextCursor: null });
    return undefined;
  };
}

const LABELS: Record<(typeof SESSION_STATES)[number], string> = {
  qr_required: 'Cần quét QR',
  connecting: 'Đang kết nối',
  connected: 'Đã kết nối',
  disconnected: 'Mất kết nối, đang thử lại',
  taken_over: 'Bị ngắt (Zalo Web mở ở nơi khác)',
  blocked: 'Đã dừng, cần quét lại',
};
const board = () => screen.findByRole('table', { name: 'Sức khỏe kết nối' });
const cards = () => screen.getByRole('list', { name: 'Sức khỏe kết nối theo cơ sở' });
const healthCalls = (calls: Call[]) => calls.filter((c) => c.path === '/channel-accounts/health');

describe('Kênh Zalo page', () => {
  it.each(SESSION_STATES)(
    'shows the state %s in Vietnamese in the table and the card',
    async (s) => {
      mockApi(routes(manager, { items: [healthItem(1, { sessionState: s })] }));
      renderScreen(<ChannelPage />);
      const table = await board();
      expect(within(table).getByText(LABELS[s])).toBeTruthy();
      expect(within(cards()).getByText(LABELS[s])).toBeTruthy();
    },
  );

  it('shows the columns, the times in Ho Chi Minh City and the update time', async () => {
    mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    const table = await board();
    for (const column of ['Cơ sở', 'Trạng thái', 'Nhận cuối', 'Dò sống cuối', 'Rớt 24h'])
      expect(within(table).getByRole('columnheader', { name: column })).toBeTruthy();
    expect(within(table).getAllByText('09:41').length).toBe(2);
    expect(screen.getByText('Cập nhật tự động · 09:42')).toBeTruthy();
    expect(within(cards()).getByText('Nhận cuối 09:41 · Rớt 24h: 1')).toBeTruthy();
    expect(screen.getByText(/Lưu ý vận hành: không mở Zalo Web bằng/)).toBeTruthy();
  });

  it('marks a connected account without a recent probe as unconfirmed', async () => {
    mockApi(routes(manager, { items: [healthItem(1, { unconfirmed: true })] }));
    renderScreen(<ChannelPage />);
    const table = await board();
    expect(within(table).getByText('Chưa xác nhận kết nối')).toBeTruthy();
    expect(within(table).getByRole('img', { name: 'Dò sống quá hạn' })).toBeTruthy();
    expect(within(table).queryByText('Đã kết nối')).toBeNull();
  });

  it('shows a branch whose account was removed as not connected, with no health row', async () => {
    mockApi(
      routes(owner, {
        items: [healthItem(1)],
        branches: [branch(1), branch(3)],
        accounts: [account(1)],
      }),
    );
    renderScreen(<ChannelPage />);
    const list = await screen.findByRole('table', { name: 'Tài khoản Zalo theo cơ sở' });
    const q3 = within(list).getByRole('rowheader', { name: 'Cơ sở Q3' }).closest('tr');
    expect(q3 && within(q3).getByText('Chưa kết nối')).toBeTruthy();
    expect(within(await board()).queryByText('Cơ sở Q3')).toBeNull();
  });

  it.each([500, 503])('says the board failed on %i and retries on request', async (status) => {
    const calls = mockApi(
      routes(manager, {
        health: () => problem(status, status === 500 ? 'INTERNAL_ERROR' : 'SERVICE_UNAVAILABLE'),
      }),
    );
    renderScreen(<ChannelPage />);
    expect(await screen.findByText('Không tải được.')).toBeTruthy();
    expect(healthCalls(calls)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(healthCalls(calls)).toHaveLength(2));
  });

  it('says there is no account yet when the board is empty', async () => {
    mockApi(routes(manager, { items: [] }));
    renderScreen(<ChannelPage />);
    expect(
      await screen.findByText(
        'Chưa có tài khoản Zalo nào. Kết nối Zalo cho cơ sở đầu tiên để nhận tin khách.',
      ),
    ).toBeTruthy();
  });

  it('gives a manager the board only: no owner list, no button', async () => {
    const calls = mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    await board();
    expect(calls.filter((c) => c.path.startsWith('/channel-accounts')).map((c) => c.path)).toEqual([
      '/channel-accounts/health',
    ]);
    expect(calls.some((c) => c.path === '/branches')).toBe(false);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(screen.queryByRole('table', { name: 'Tài khoản Zalo theo cơ sở' })).toBeNull();
  });

  it('shows the 403 page without channel.view and asks nothing about channels', async () => {
    const calls = mockApi(routes(managerMe));
    renderScreen(<ChannelPage />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path.startsWith('/channel-accounts'))).toBe(false);
  });

  it('reads an unknown reason code as "Không rõ" and never shows the code', async () => {
    mockApi(
      routes(manager, {
        items: [healthItem(1, { sessionState: 'disconnected', statusReason: 'zzz_new' })],
      }),
    );
    renderScreen(<ChannelPage />);
    expect(within(await board()).getByText('Không rõ')).toBeTruthy();
    expect(document.body.textContent).not.toContain('zzz_new');
  });

  it('labels known reason codes', async () => {
    mockApi(routes(manager, { items: [healthItem(1, { statusReason: 'listener_closed' })] }));
    renderScreen(<ChannelPage />);
    expect(within(await board()).getByText('Mất kết nối mạng')).toBeTruthy();
  });

  it('reloads the board on a realtime sync', async () => {
    const calls = mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    await board();
    expect(healthCalls(calls)).toHaveLength(1);
    act(() => realtime.sync?.());
    await waitFor(() => expect(healthCalls(calls)).toHaveLength(2));
  });

  it('reads every page of the health list', async () => {
    let page = 0;
    const calls = mockApi(
      routes(manager, {
        health: () => {
          page += 1;
          return json({
            items: [healthItem(page)],
            nextCursor: page === 1 ? uid(99) : null,
            asOf: AS_OF,
          });
        },
      }),
    );
    renderScreen(<ChannelPage />);
    const table = await board();
    await waitFor(() => expect(within(table).getByText('Cơ sở Q2')).toBeTruthy());
    const searches = healthCalls(calls).map((c) => new URLSearchParams(c.search));
    expect(searches[0]?.get('limit')).toBe('100');
    expect(searches[1]?.get('cursor')).toBe(uid(99));
  });
});
