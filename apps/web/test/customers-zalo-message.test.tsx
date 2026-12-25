// @vitest-environment jsdom
// S34-03b; US-CUS-21; invariants 2, 6, 7: "Nhắn Zalo" on the profile. A lookup spends quota: it is
// sent only on a press, once, and never again by itself. The API is a scripted fetch.
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ZaloMessageButton } from '../components/customers/zalo-message-dialog';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

beforeEach(() => {
  polyfillDialog();
  push.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (...names: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(names.map((name) => [name, ALL])),
});
const full = meWith('customer.view', 'chat.send', 'chat.view');
const ID = uid(70);
const ACCOUNT = uid(40);
const CONVERSATION = uid(50);
const LOOKUP = 'ticket-1';
const account = (over: Record<string, unknown> = {}) => ({
  channelAccountId: ACCOUNT,
  displayName: 'Hoa Mai Q1',
  reach: 'unknown',
  conversationId: null,
  needsReconnect: false,
  ...over,
});
const lookupResult = (status: string) => ({
  status,
  lookupId: status === 'found' ? LOOKUP : null,
  expiresAt: null,
  displayName: status === 'found' ? 'Thu Hà Zalo' : null,
  avatarUrl: null,
});

type Route = (call: Call) => Response | Promise<Response> | undefined;
function setup(
  options: { me?: unknown; items?: unknown[]; hasPhone?: boolean; over?: Route } = {},
) {
  const calls = mockApi((call) => {
    const custom = options.over?.(call);
    if (custom) return custom;
    if (call.path === '/me') return json(options.me ?? full);
    if (call.path === `/customers/${ID}/zalo-accounts`)
      return json({ items: options.items ?? [account()] });
    if (call.path === `/customers/${ID}/conversations`)
      return json({ conversationId: CONVERSATION });
    if (call.path === '/customers/zalo-lookups') return json(lookupResult('found'));
    if (call.path === '/customers/zalo-lookups/confirm')
      return json({ conversationId: CONVERSATION, customerId: ID, created: false });
    return undefined;
  });
  renderScreen(<ZaloMessageButton customerId={ID} hasPhone={options.hasPhone ?? true} />);
  return calls;
}
const posts = (calls: Call[]) => calls.filter((call) => call.method === 'POST');
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const openDialog = () => press('Nhắn Zalo');
const HREF = `/hop-chat/${CONVERSATION}`;

describe('message on Zalo', () => {
  it.each([
    ['customer.view', ['chat.send', 'chat.view']],
    ['chat.send', ['customer.view', 'chat.view']],
    ['chat.view and chat.queue', ['customer.view', 'chat.send']],
  ])('has no button and asks nothing without %s', async (_missing, names) => {
    const calls = setup({ me: meWith(...names) });
    await waitFor(() => expect(calls.some((call) => call.path === '/me')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole('button', { name: 'Nhắn Zalo' })).toBeNull();
    expect(calls.some((call) => call.path.endsWith('/zalo-accounts'))).toBe(false);
  });

  it('shows the button with chat.queue only, and asks for accounts on press only', async () => {
    const calls = setup({ me: meWith('customer.view', 'chat.send', 'chat.queue') });
    await screen.findByRole('button', { name: 'Nhắn Zalo' });
    expect(calls.some((call) => call.path.endsWith('/zalo-accounts'))).toBe(false);
  });

  it('says when there is no account', async () => {
    setup({ items: [] });
    await openDialog();
    expect(await screen.findByText(/Không có tài khoản Zalo nào/)).toBeTruthy();
  });

  it('offers a retry when the accounts do not load', async () => {
    const calls = setup({
      over: (call) => (call.path.endsWith('/zalo-accounts') ? problem(500, 'INTERNAL') : undefined),
    });
    await openDialog();
    await press('Thử lại');
    await waitFor(() =>
      expect(calls.filter((call) => call.path.endsWith('/zalo-accounts'))).toHaveLength(2),
    );
  });

  it.each([false, true])(
    'opens an existing thread with one POST (needsReconnect %s)',
    async (needsReconnect) => {
      const opened = uid(51);
      const calls = setup({
        items: [account({ reach: 'conversation', conversationId: CONVERSATION, needsReconnect })],
        over: (call) =>
          call.path === `/customers/${ID}/conversations`
            ? json({ conversationId: opened })
            : undefined,
      });
      await openDialog();
      await press('Mở hội thoại');
      await waitFor(() => expect(push).toHaveBeenCalledWith(`/hop-chat/${opened}`));
      expect(push).toHaveBeenCalledTimes(1);
      expect(posts(calls).map((call) => [call.path, call.body])).toEqual([
        [`/customers/${ID}/conversations`, { channelAccountId: ACCOUNT }],
      ]);
    },
  );

  it('does not navigate when opening an existing thread fails', async () => {
    const calls = setup({
      items: [account({ reach: 'conversation', conversationId: CONVERSATION })],
      over: (call) =>
        call.path === `/customers/${ID}/conversations` ? problem(404, 'NOT_FOUND') : undefined,
    });
    await openDialog();
    await press('Mở hội thoại');
    expect(await screen.findByText(/Không còn tìm thấy/)).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    expect(push).not.toHaveBeenCalled();
  });

  it('opens the conversation of a known person with one POST', async () => {
    const calls = setup({ items: [account({ reach: 'known' })] });
    await openDialog();
    await press('Mở hội thoại');
    await waitFor(() => expect(push).toHaveBeenCalledWith(HREF));
    expect(posts(calls).map((call) => [call.path, call.body])).toEqual([
      [`/customers/${ID}/conversations`, { channelAccountId: ACCOUNT }],
    ]);
  });

  it('looks up, shows the person, confirms and opens', async () => {
    const calls = setup();
    await openDialog();
    await press('Tìm trên Zalo');
    expect(await screen.findByText('Thu Hà Zalo')).toBeTruthy();
    await press('Xác nhận và nhắn');
    await waitFor(() => expect(push).toHaveBeenCalledWith(HREF));
    expect(posts(calls).map((call) => call.body)).toEqual([
      { channelAccountId: ACCOUNT, customerId: ID },
      { lookupId: LOOKUP },
    ]);
  });

  it('opens the conversation when the lookup answers known', async () => {
    const calls = setup({
      over: (call) =>
        call.path === '/customers/zalo-lookups' ? json(lookupResult('known')) : undefined,
    });
    await openDialog();
    await press('Tìm trên Zalo');
    await waitFor(() => expect(push).toHaveBeenCalledWith(HREF));
    expect(posts(calls).map((call) => call.path)).toEqual([
      '/customers/zalo-lookups',
      `/customers/${ID}/conversations`,
    ]);
  });

  it.each([
    ['not_found', 'Không tìm thấy tài khoản Zalo với số này.'],
    ['blocked', 'Người dùng này không cho tìm qua số điện thoại.'],
    ['rate_limited', /đã hết lượt tìm trong giờ/],
    ['not_connected', 'Tài khoản Zalo đang mất kết nối.'],
    ['failed', 'Chưa tìm được. Vui lòng thử lại sau.'],
  ])('reports %s and sends nothing else', async (status, text) => {
    const calls = setup({
      over: (call) =>
        call.path === '/customers/zalo-lookups' ? json(lookupResult(status)) : undefined,
    });
    await openDialog();
    await press('Tìm trên Zalo');
    expect(await screen.findByText(text)).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    expect(screen.queryByRole('button', { name: 'Xác nhận và nhắn' })).toBeNull();
  });

  it.each([
    [403, 'FORBIDDEN', /không có quyền/],
    [404, 'NOT_FOUND', /Không còn tìm thấy/],
    [500, 'INTERNAL', /Chưa thực hiện được/],
    [409, 'ZALO_LOOKUP_EXPIRED', /đã hết hạn/],
    [409, 'ZALO_IDENTITY_CONFLICT', /đã thuộc một hồ sơ khác/],
    [409, 'ZALO_IDENTITY_UNKNOWN', /Chưa biết Zalo của khách/],
    [409, 'CUSTOMER_PHONE_MISSING', /chưa có SĐT để tìm/],
    [409, 'PHONE_EXISTS', /đã thuộc một khách trong spa/],
    [409, 'CHANNEL_ACCOUNT_DISCONNECTED', /Hãy quét lại QR/],
    [409, 'CHANNEL_ACCOUNT_REMOVED', /đã được gỡ/],
    [0, 'NETWORK', /Chưa thực hiện được/],
  ])('explains a %s %s and does not resend', async (status, code, text) => {
    const calls = setup({
      over: (call) => {
        if (call.path !== '/customers/zalo-lookups') return undefined;
        return status === 0 ? Promise.reject(new TypeError('offline')) : problem(status, code);
      },
    });
    await openDialog();
    await press('Tìm trên Zalo');
    expect(await screen.findByText(text)).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
  });

  it('drops an expired result and goes back to the choice', async () => {
    setup({
      over: (call) =>
        call.path.endsWith('/confirm') ? problem(409, 'ZALO_LOOKUP_EXPIRED') : undefined,
    });
    await openDialog();
    await press('Tìm trên Zalo');
    await press('Xác nhận và nhắn');
    expect(await screen.findByText(/đã hết hạn/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tìm trên Zalo' })).toBeTruthy();
  });

  it('sends one request per step on a double press and stays open while busy', async () => {
    const release: ((response: Response) => void)[] = [];
    const calls = setup({
      over: (call) =>
        call.method === 'POST'
          ? new Promise<Response>((resolve) => release.push(resolve))
          : undefined,
    });
    await openDialog();
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Tìm trên Zalo' }));
    const dialog = screen.getByRole('dialog', { name: 'Nhắn Zalo' });
    const cancel = new Event('cancel', { cancelable: true });
    fireEvent(dialog, cancel);
    expect(cancel.defaultPrevented).toBe(true);
    await press('Đóng');
    expect(screen.getByRole('dialog', { name: 'Nhắn Zalo' })).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    release[0]!(json(lookupResult('found')));
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Xác nhận và nhắn' }));
    expect(posts(calls)).toHaveLength(2);
    release[1]!(json({ conversationId: CONVERSATION, customerId: ID, created: false }));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  });

  it.each([
    [{ needsReconnect: true }, true, 'Cần quét lại QR'],
    [{}, false, 'Khách chưa có SĐT'],
  ])('disables an account that cannot be used (%j)', async (over, hasPhone, note) => {
    const calls = setup({ items: [account(over)], hasPhone });
    await openDialog();
    expect(await screen.findByText(note)).toBeTruthy();
    expect((screen.getByRole('radio') as HTMLInputElement).disabled).toBe(true);
    await press('Mở hội thoại');
    expect(posts(calls)).toHaveLength(0);
  });
});
