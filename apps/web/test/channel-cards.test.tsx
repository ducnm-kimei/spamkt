// @vitest-environment jsdom
import { act, cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelPage } from '../components/channel/channel-page';
import { QrCountdown } from '../components/channel/qr-countdown';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));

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
const account = {
  id: uid(41),
  branchId: uid(2),
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: 'connected',
  statusReason: null,
  displayName: 'Spa Hoa Mai Q1',
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastConnectedAt: '2026-11-06T00:12:00.000Z',
  createdAt: '2026-11-01T00:00:00.000Z',
};
const health = {
  ...account,
  branchName: 'Cơ sở Q1',
  unconfirmed: false,
  drops24h: 1,
  lastEventAt: '2026-11-06T02:41:00.000Z',
  lastProbeAt: '2026-11-06T02:41:00.000Z',
};
const branches = [1, 3].map((n) => ({
  id: uid(1 + n),
  name: `Cơ sở Q${n}`,
  address: null,
  phone: null,
  status: 'active',
}));
const routes = (me: unknown) => (call: Call) => {
  if (call.path === '/me') return json(me);
  if (call.path === '/channel-accounts/health')
    return json({ items: [health], nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
  if (call.path === '/branches') return json({ items: branches, nextCursor: null });
  if (call.path === '/channel-accounts') return json({ items: [account], nextCursor: null });
  if (call.path === '/channel-accounts/branch-links') return json({ items: [], nextCursor: null });
  return undefined;
};
const cardList = () => screen.findByRole('list', { name: 'Kết nối Zalo theo cơ sở' });

describe('Zalo connection cards', () => {
  it('gives the owner one card per branch with health and actions inside that card', async () => {
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    const list = await cardList();
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    const q1 = within(list).getByRole('heading', { level: 3, name: 'Cơ sở Q1' }).closest('li');
    expect(q1).not.toBeNull();
    if (!q1) throw new Error('Missing Q1 card');
    expect(within(q1).getByText('Đã kết nối')).toBeTruthy();
    expect(within(q1).getByText('Zalo: Spa Hoa Mai Q1')).toBeTruthy();
    expect(Array.from(q1.querySelectorAll('dt'), (term) => term.textContent)).toEqual([
      'Nhận cuối',
      'Dò sống cuối',
      'Rớt 24h',
      'Lý do gần nhất',
      'Đổi lúc',
    ]);
    expect(within(q1).getByRole('button', { name: 'Quét QR lại cho Cơ sở Q1' })).toBeTruthy();
    expect(within(q1).getByRole('button', { name: 'Gỡ Zalo khỏi Cơ sở Q1' })).toBeTruthy();
    const q3 = within(list).getByRole('heading', { level: 3, name: 'Cơ sở Q3' }).closest('li');
    expect(q3).not.toBeNull();
    if (!q3) throw new Error('Missing Q3 card');
    expect(within(q3).getByText('Chưa kết nối')).toBeTruthy();
    expect(q3.querySelectorAll('dt')).toHaveLength(0);
    expect(
      within(q3).getByRole('button', { name: 'Kết nối bằng QR cho Cơ sở Q3' }).textContent,
    ).toBe('Kết nối bằng QR');
  });

  it('gives the manager scoped health cards with no buttons and no branch request', async () => {
    const calls = mockApi(routes(manager));
    renderScreen(<ChannelPage />);
    const list = await cardList();
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByRole('heading', { level: 3, name: 'Cơ sở Q1' })).toBeTruthy();
    expect(screen.queryAllByRole('button')).toHaveLength(0);
    expect(calls.some((call) => call.path === '/branches')).toBe(false);
  });

  it('combines owner-only and operations reminders in exactly one notice', async () => {
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    await cardList();
    const notes = screen.getAllByRole('note');
    expect(notes).toHaveLength(1);
    expect(notes[0]?.textContent).toContain(
      'Chỉ Chủ sở hữu và Quản lý (với cơ sở mình phụ trách) được kết nối và quét lại QR Zalo',
    );
    expect(notes[0]?.textContent).toContain(
      'Zalo PC và app Zalo trên điện thoại vẫn dùng bình thường',
    );
  });

  it('never displays sending quotas (C-11)', async () => {
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    await cardList();
    expect(document.body.textContent).not.toMatch(/tin \/ giờ|tin \/ ngày|Giới hạn/);
  });
});

describe('QrCountdown', () => {
  it('counts device-clock seconds down to zero and clears the interval on unmount', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-06T02:42:00.000Z'));
    const view = renderScreen(<QrCountdown deadline={Date.now() + 120_000} />);
    const sentence = () => screen.getByText(/Mã hết hạn sau/);
    expect(sentence().textContent).toBe('Mã hết hạn sau 120 giây');
    expect(sentence().getAttribute('aria-live')).toBe('off');
    expect(sentence().querySelector('b')?.textContent).toContain('120');
    act(() => vi.advanceTimersByTime(5_000));
    expect(sentence().textContent).toBe('Mã hết hạn sau 115 giây');
    act(() => vi.advanceTimersByTime(120_000));
    expect(sentence().textContent).toBe('Mã hết hạn sau 0 giây');
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});
