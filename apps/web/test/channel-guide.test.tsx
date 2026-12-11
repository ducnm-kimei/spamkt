// @vitest-environment jsdom
// S2-20a: the in-app Zalo operations guide (Cài đặt → Kênh Zalo → Chi tiết) and the Q-08 wording:
// Zalo PC alongside is allowed, only Zalo Web kicks the session. The API is a scripted fetch; the
// realtime hooks of the Kênh Zalo page are stand-ins (no socket).
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChannelPage } from '../components/channel/channel-page';
import { OperationsGuide } from '../components/channel/operations-guide';
import messages from '../messages/vi.json';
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

const routes = (me: unknown) => (c: Call) => {
  if (c.path === '/me') return json(me);
  if (c.path === '/channel-accounts/health')
    return json({ items: [], nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
  if (
    c.path === '/branches' ||
    c.path === '/channel-accounts' ||
    c.path === '/channel-accounts/branch-links'
  )
    return json({ items: [], nextCursor: null });
  return undefined;
};

const SECTIONS = [
  'Trước khi kết nối',
  'Kết nối bằng mã QR',
  'Zalo Web, Zalo PC và điện thoại',
  'Đọc trạng thái kết nối',
  'Quét QR lại',
  'Gỡ tài khoản Zalo',
  'Sự cố thường gặp',
];
const GUIDE_STATES = [
  'connected',
  'connecting',
  'unconfirmed',
  'disconnected',
  'qr_required',
  'taken_over',
  'blocked',
] as const;

// Spelled in two parts so that `grep -rn` over apps/web for the retired wording finds nothing.
const RETIRED = ['Web', 'PC'].join('/');

function strings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

describe('Zalo operations guide', () => {
  it.each([
    ['owner', owner],
    ['manager', manager],
  ])('shows the title and the 7 sections in order to the %s', async (_who, me) => {
    mockApi(routes(me));
    renderScreen(<OperationsGuide />);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Hướng dẫn vận hành Zalo' }),
    ).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent)).toEqual(
      SECTIONS,
    );
  });

  it('shows the 403 page without channel.view and asks nothing about channels', async () => {
    const calls = mockApi(routes(managerMe));
    renderScreen(<OperationsGuide />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Hướng dẫn vận hành Zalo' })).toBeNull();
    expect(calls.some((c) => c.path.startsWith('/channel-accounts'))).toBe(false);
  });

  it('says Zalo PC may run alongside and Zalo Web must not be opened (Q-08)', async () => {
    mockApi(routes(owner));
    renderScreen(<OperationsGuide />);
    const devices = await screen.findByRole('region', { name: 'Zalo Web, Zalo PC và điện thoại' });
    const text = devices.textContent ?? '';
    expect(text).toMatch(/Zalo PC[^.]*song song được/);
    expect(text).toContain('Không mở Zalo Web');
    expect(text).toContain('"Gửi từ thiết bị khác"');
  });

  it('has no "Zalo Web or PC" wording left in any channel string', () => {
    const all = strings(messages.channel);
    expect(all.length).toBeGreaterThan(50);
    expect(all.filter((s) => s.includes(RETIRED))).toEqual([]);
  });

  it('links back to the Kênh Zalo page', async () => {
    mockApi(routes(manager));
    renderScreen(<OperationsGuide />);
    const back = await screen.findByRole('link', { name: 'Quay lại Kênh Zalo' });
    expect(back.getAttribute('href')).toBe('/cai-dat/kenh-zalo');
  });

  it('names every state with the label of the catalog and a glyph', async () => {
    mockApi(routes(manager));
    renderScreen(<OperationsGuide />);
    const states = await screen.findByRole('region', { name: 'Đọc trạng thái kết nối' });
    for (const key of GUIDE_STATES) {
      const term = within(states).getByText(messages.channel.state[key], { selector: 'dt *' });
      expect(term.closest('dt')?.textContent).toMatch(/^[●◐⚠]/);
    }
    for (const column of ['lastEvent', 'lastProbe', 'drops', 'reason'] as const)
      expect(states.textContent).toContain(`"${messages.channel.board[column]}"`);
  });

  it('fills button names from the existing keys', async () => {
    mockApi(routes(owner));
    renderScreen(<OperationsGuide />);
    const connect = await screen.findByRole('region', { name: 'Kết nối bằng mã QR' });
    expect(connect.textContent).toContain(`"${messages.channel.connect.button}"`);
    expect(connect.textContent).toContain(`"${messages.channel.connect.showQr}"`);
    expect(connect.textContent).toContain(`"${messages.channel.qr.newCode}"`);
    const rescan = screen.getByRole('region', { name: 'Quét QR lại' });
    expect(rescan.textContent).toContain(`"${messages.channel.rescan.button}"`);
    const remove = screen.getByRole('region', { name: 'Gỡ tài khoản Zalo' });
    expect(remove.textContent).toContain(`"${messages.channel.remove.button}"`);
    const trouble = screen.getByRole('region', { name: 'Sự cố thường gặp' });
    expect(trouble.textContent).toContain(`"${messages.inbox.message.state.unknown}"`);
  });
});

describe('Kênh Zalo page notice', () => {
  it.each([
    ['owner', owner],
    ['manager', manager],
  ])('links the %s to the operations guide', async (_who, me) => {
    mockApi(routes(me));
    renderScreen(<ChannelPage />);
    const note = await screen.findByRole('note');
    expect(note.textContent).toContain('Zalo PC và app Zalo trên điện thoại vẫn dùng bình thường');
    const more = within(note).getByRole('link', { name: 'Xem hướng dẫn vận hành Zalo' });
    expect(more.getAttribute('href')).toBe('/cai-dat/kenh-zalo/huong-dan');
    expect(more.textContent).toBe('Chi tiết');
  });
});
