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
// S15-03c: a Quản lý holds channel.connect at `branch` scope for the branches they are assigned.
const B1 = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const connectManager = {
  ...managerMe,
  permissions: { ...managerMe.permissions, 'channel.view': B1, 'channel.connect': B1 },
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
    links?: unknown[];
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
    if (c.path === '/channel-accounts/branch-links')
      return json({ items: options.links ?? [], nextCursor: null });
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
const cardList = () => screen.findByRole('list', { name: 'Kết nối Zalo theo cơ sở' });
const healthCalls = (calls: Call[]) => calls.filter((c) => c.path === '/channel-accounts/health');

describe('Kênh Zalo page', () => {
  it.each(SESSION_STATES)(
    'shows the state %s in Vietnamese in the table and the card',
    async (s) => {
      mockApi(routes(manager, { items: [healthItem(1, { sessionState: s })] }));
      renderScreen(<ChannelPage />);
      const list = await cardList();
      expect(within(list).getByText(LABELS[s])).toBeTruthy();
    },
  );

  it('shows the columns, the times in Ho Chi Minh City and the update time', async () => {
    mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    const list = await cardList();
    for (const term of ['Nhận cuối', 'Dò sống cuối', 'Rớt 24h'])
      expect(within(list).getByText(term)).toBeTruthy();
    expect(within(list).getAllByText('09:41').length).toBe(2);
    expect(screen.getByText('Cập nhật tự động · 09:42')).toBeTruthy();
    expect(within(list).getByText('Rớt 24h').nextElementSibling?.textContent).toBe('1');
    expect(screen.getByText(/Lưu ý vận hành: không mở Zalo Web bằng/)).toBeTruthy();
  });

  it('marks a connected account without a recent probe as unconfirmed', async () => {
    mockApi(routes(manager, { items: [healthItem(1, { unconfirmed: true })] }));
    renderScreen(<ChannelPage />);
    const list = await cardList();
    expect(within(list).getByText('Chưa xác nhận kết nối')).toBeTruthy();
    expect(within(list).getByRole('img', { name: 'Dò sống quá hạn' })).toBeTruthy();
    expect(within(list).queryByText('Đã kết nối')).toBeNull();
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
    const list = await cardList();
    const q3 = within(list).getByRole('heading', { name: 'Cơ sở Q3' }).closest('li');
    expect(q3 && within(q3).getByText('Chưa kết nối')).toBeTruthy();
    expect(q3 && within(q3).queryByText('Nhận cuối')).toBeNull();
  });

  it('shows a shared account under every linked branch, never "not connected" (S15-03c)', async () => {
    // Account Q2 was created at Q2 (home branch) and is also linked to Q1. The Quản lý holds Q1
    // only: the API lists Q1 as their branch and the account through its branch list.
    const calls = mockApi(
      routes(connectManager, {
        items: [healthItem(2)],
        branches: [branch(1)],
        accounts: [account(2)],
        links: [
          {
            channelAccountId: uid(42),
            branches: [
              { branchId: uid(2), isDefault: true },
              { branchId: uid(3), isDefault: true },
            ],
          },
        ],
      }),
    );
    renderScreen(<ChannelPage />);
    const list = await cardList();
    expect(calls.some((c) => c.path === '/channel-accounts/branch-links')).toBe(true);
    const q1 = within(list).getByRole('heading', { name: 'Cơ sở Q1' }).closest('li');
    expect(q1 && within(q1).getAllByText(/Spa Hoa Mai Q2/).length).toBeGreaterThan(0);
    expect(within(list).queryByText('Chưa kết nối')).toBeNull();
    expect(screen.queryAllByRole('button', { name: /^Kết nối bằng QR/ })).toHaveLength(0);
    expect(
      screen.getAllByRole('button', { name: 'Quét QR lại cho Cơ sở Q1' }).length,
    ).toBeGreaterThan(0);
  });

  it('still offers to connect a branch with no linked account (S15-03c)', async () => {
    mockApi(
      routes(connectManager, {
        items: [healthItem(2)],
        branches: [branch(1)],
        accounts: [account(2)],
        links: [{ channelAccountId: uid(42), branches: [{ branchId: uid(3), isDefault: true }] }],
      }),
    );
    renderScreen(<ChannelPage />);
    const list = await cardList();
    expect(within(list).getAllByText('Chưa kết nối').length).toBeGreaterThan(0);
    expect(
      screen.getAllByRole('button', { name: 'Kết nối bằng QR cho Cơ sở Q1' }).length,
    ).toBeGreaterThan(0);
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
    await cardList();
    expect(calls.filter((c) => c.path.startsWith('/channel-accounts')).map((c) => c.path)).toEqual([
      '/channel-accounts/health',
    ]);
    expect(calls.some((c) => c.path === '/branches')).toBe(false);
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(within(await cardList()).queryByText('Chưa kết nối')).toBeNull();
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
    expect(within(await cardList()).getByText('Không rõ')).toBeTruthy();
    expect(document.body.textContent).not.toContain('zzz_new');
  });

  it('labels known reason codes', async () => {
    mockApi(routes(manager, { items: [healthItem(1, { statusReason: 'listener_closed' })] }));
    renderScreen(<ChannelPage />);
    expect(within(await cardList()).getByText('Mất kết nối mạng')).toBeTruthy();
  });

  it('reloads the board on a realtime sync', async () => {
    const calls = mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    await cardList();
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
    const list = await cardList();
    await waitFor(() => expect(within(list).getByText('Cơ sở Q2')).toBeTruthy());
    const searches = healthCalls(calls).map((c) => new URLSearchParams(c.search));
    expect(searches[0]?.get('limit')).toBe('100');
    expect(searches[1]?.get('cursor')).toBe(uid(99));
  });
});
