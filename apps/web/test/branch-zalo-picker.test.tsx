// @vitest-environment jsdom
// S15-11a: the per-branch Zalo picker (helper, PUT body, default fix-up) and the stranger notice.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ChannelPage } from '../components/channel/channel-page';
import {
  fixDefault,
  initialPickerState,
  toggleAccount,
} from '../components/channel/branch-zalo-picker';
import type { ChannelAccount } from '../lib/channel/queries';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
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
const viewer = {
  ...managerMe,
  permissions: {
    ...managerMe.permissions,
    'channel.view': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
};
const A = uid(41);
const B = uid(42);
const BRANCH = uid(2);
const account = (id: string, name: string, branchId = BRANCH) => ({
  id,
  branchId,
  kind: 'zalo_personal',
  desiredState: 'running',
  sessionState: 'connected',
  statusReason: null,
  statusChangedAt: '2026-11-06T00:12:00.000Z',
  lastConnectedAt: null,
  displayName: name,
  createdAt: '2026-11-01T00:00:00.000Z',
});

describe('picker state helpers', () => {
  const accounts = [account(A, 'Zalo A'), account(B, 'Zalo B')] as ChannelAccount[];
  it('reads the checked accounts and the default from the links', () => {
    const links = [
      { channelAccountId: A, branches: [{ branchId: BRANCH, isDefault: false }] },
      { channelAccountId: B, branches: [{ branchId: BRANCH, isDefault: true }] },
    ];
    expect(initialPickerState(BRANCH, accounts, links)).toEqual({
      checked: [A, B],
      defaultId: B,
    });
  });
  it('counts an account without a links entry for its home branch only', () => {
    expect(initialPickerState(BRANCH, accounts, [])).toEqual({ checked: [A, B], defaultId: A });
    expect(initialPickerState(uid(9), accounts, [])).toEqual({ checked: [], defaultId: null });
  });
  it('keeps the default among the checked, or null when none is checked', () => {
    expect(fixDefault({ checked: [A], defaultId: B })).toEqual({ checked: [A], defaultId: A });
    expect(fixDefault({ checked: [], defaultId: A })).toEqual({ checked: [], defaultId: null });
    const afterUncheck = toggleAccount({ checked: [A, B], defaultId: B }, B);
    expect(afterUncheck).toEqual({ checked: [A], defaultId: A });
    expect(toggleAccount(afterUncheck, A)).toEqual({ checked: [], defaultId: null });
  });
});

function routes(me: unknown, onPut: (c: Call) => void = () => undefined) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/channel-accounts/health')
      return json({ items: [], nextCursor: null, asOf: '2026-11-06T02:42:00.000Z' });
    if (c.path === '/branches')
      return json({
        items: [{ id: BRANCH, name: 'Cơ sở Q1', address: null, phone: null, status: 'active' }],
        nextCursor: null,
      });
    if (c.path === '/channel-accounts' && c.method === 'GET')
      return json({ items: [account(A, 'Zalo A'), account(B, 'Zalo B')], nextCursor: null });
    if (c.path === '/channel-accounts/branch-links') return json({ items: [], nextCursor: null });
    if (c.path === `/channel-accounts/branch-links/${BRANCH}` && c.method === 'PUT') {
      onPut(c);
      return json({ items: [], nextCursor: null });
    }
    return undefined;
  };
}

describe('branch Zalo picker', () => {
  it('saves the checked accounts and a default that stays among them', async () => {
    const puts: Call[] = [];
    mockApi(routes(owner, (c) => puts.push(c)));
    renderScreen(<ChannelPage />);
    const user = userEvent.setup();
    const open = await screen.findAllByRole('button', { name: 'Chọn Zalo phục vụ Cơ sở Q1' });
    await user.click(open[0] as HTMLElement);
    const box = await screen.findByRole('dialog', { name: 'Zalo phục vụ cơ sở Cơ sở Q1' });
    const a = within(box).getByRole('checkbox', { name: /Zalo A/ });
    expect((a as HTMLInputElement).checked).toBe(true);
    await user.click(within(box).getByRole('radio', { name: 'Mặc định cho Zalo B' }));
    await user.click(within(box).getByRole('checkbox', { name: /Zalo B/ }));
    // B was the default and is now unchecked: the default falls back to A.
    expect(
      (within(box).getByRole('radio', { name: 'Mặc định cho Zalo A' }) as HTMLInputElement).checked,
    ).toBe(true);
    await user.click(within(box).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]?.body).toEqual({ channelAccountIds: [A], defaultChannelAccountId: A });
  });

  it('shows the stranger-message notice to the owner', async () => {
    mockApi(routes(owner));
    renderScreen(<ChannelPage />);
    expect(await screen.findByText(/cho phép nhận tin nhắn từ người lạ/)).toBeTruthy();
  });

  it('hides the button from a user without channel.connect', async () => {
    mockApi(routes(viewer));
    renderScreen(<ChannelPage />);
    await screen.findByText(/Lưu ý vận hành/);
    expect(screen.queryByRole('button', { name: /Chọn Zalo/ })).toBeNull();
    expect(screen.queryByText(/cho phép nhận tin nhắn từ người lạ/)).toBeNull();
  });
});
