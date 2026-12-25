// @vitest-environment jsdom
// S34-03c; US-CUS-22; invariants 2, 6, 7: "Tìm trên Zalo" when a full phone finds no customer. A
// lookup spends quota: it is sent only on a press, once. The phone never goes into a URL.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/khach-hang/page';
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
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  usePathname: () => '/khach-hang',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

beforeEach(() => {
  polyfillDialog();
  vi.stubGlobal('scrollTo', vi.fn());
  push.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [] as string[], assigned: false, own: false };
const BRANCH = { all: false, branchIds: [uid(9)], assigned: false, own: false };
const FULL = ['customer.view', 'customer.edit', 'chat.send', 'chat.view'];
const meWith = (names: string[], over: Record<string, typeof ALL> = {}) => ({
  ...ownerMe,
  permissions: { ...Object.fromEntries(names.map((name) => [name, ALL])), ...over },
});
const PHONE = '0900000000';
const ACCOUNT = uid(40);
const CONVERSATION = uid(50);
const LOOKUP = 'ticket-1';
const account = (over: Record<string, unknown> = {}) => ({
  channelAccountId: ACCOUNT,
  displayName: 'Hoa Mai Q1',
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
  options: { me?: unknown; items?: unknown[]; customers?: unknown[]; over?: Route } = {},
) {
  const calls = mockApi((call) => {
    const custom = options.over?.(call);
    if (custom) return custom;
    if (call.path === '/me') return json(options.me ?? meWith(FULL));
    if (call.path === '/customers')
      return json({ items: options.customers ?? [], nextCursor: null });
    if (call.path === '/customer-tags') return json({ items: [] });
    if (call.path === '/customers/zalo-lookups/accounts')
      return json({ items: options.items ?? [account()] });
    if (call.path === '/customers/zalo-lookups') return json(lookupResult('found'));
    if (call.path === '/customers/zalo-lookups/confirm')
      return json({ conversationId: CONVERSATION, customerId: uid(70), created: true });
    return undefined;
  });
  renderScreen(<Page />);
  return calls;
}
const lookups = (calls: Call[]) => calls.filter((call) => call.path.includes('zalo-lookups'));
const posts = (calls: Call[]) => calls.filter((call) => call.method === 'POST');
const pause = () => new Promise((resolve) => setTimeout(resolve, 450));
const type = async (text: string) =>
  fireEvent.change(await screen.findByRole('searchbox'), { target: { value: text } });
const press = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));
const openDialog = async () => {
  await type(PHONE);
  await press('Tìm trên Zalo');
  await screen.findByRole('dialog');
};
/** The dialog's own search button; the list button behind it has the same name. */
const lookupButton = () =>
  within(screen.getByRole('dialog')).getByRole('button', { name: 'Tìm trên Zalo' });
const lookup = async () => {
  await screen.findByRole('radio');
  await userEvent.click(lookupButton());
};
const nameField = () => screen.findByLabelText('Họ tên khách');
const HREF = `/hop-chat/${CONVERSATION}`;

describe('find a new phone on Zalo', () => {
  it.each([
    ['without customer.edit', meWith(['customer.view', 'chat.send', 'chat.view'])],
    ['without chat.send', meWith(['customer.view', 'customer.edit', 'chat.view'])],
    ['without a chat read permission', meWith(['customer.view', 'customer.edit', 'chat.send'])],
    ['with customer.view on branches only', meWith(FULL, { 'customer.view': BRANCH })],
  ])('has no button %s', async (_case, me) => {
    const calls = setup({ me });
    await type(PHONE);
    await pause();
    expect(screen.queryByRole('button', { name: 'Tìm trên Zalo' })).toBeNull();
    expect(lookups(calls)).toEqual([]);
  });

  it.each([
    ['a partial phone', '090000', []],
    ['a name', 'Thu Hà', []],
    [
      'a CRM result',
      PHONE,
      [
        {
          id: uid(61),
          name: 'Khách 1',
          phone: '09xx xxx 123',
          tags: [],
          source: 'zalo',
          tier: 'new',
          stage: 'consulting',
          createdAt: '2026-10-01T00:00:00.000Z',
          avatarUrl: null,
          saleAssignees: [],
        },
      ],
    ],
  ])('has no button for %s', async (_case, text, customers) => {
    setup({ customers });
    await type(text);
    await pause();
    expect(screen.queryByRole('button', { name: 'Tìm trên Zalo' })).toBeNull();
  });

  it('asks nothing until pressed, then only for the accounts', async () => {
    const calls = setup();
    await type(PHONE);
    await screen.findByRole('button', { name: 'Tìm trên Zalo' });
    expect(lookups(calls)).toEqual([]);
    await press('Tìm trên Zalo');
    await screen.findByRole('radio');
    expect(lookups(calls).map((call) => [call.method, call.path])).toEqual([
      ['GET', '/customers/zalo-lookups/accounts'],
    ]);
    expect(posts(calls)).toEqual([]);
  });

  it('looks up, lets the name be changed, creates and opens', async () => {
    const calls = setup();
    await openDialog();
    await lookup();
    const field = await nameField();
    expect((field as HTMLInputElement).value).toBe('Thu Hà Zalo');
    await userEvent.clear(field);
    await userEvent.type(field, '  Chị Hà  ');
    await press('Tạo khách và nhắn');
    await waitFor(() => expect(push).toHaveBeenCalledWith(HREF));
    expect(posts(calls).map((call) => call.body)).toEqual([
      { channelAccountId: ACCOUNT, phone: PHONE },
      { lookupId: LOOKUP, fullName: 'Chị Hà' },
    ]);
    expect(lookups(calls).map((call) => call.search)).toEqual(['', '', '']);
    expect(screen.queryByText('Đã dùng hồ sơ khách có sẵn.')).toBeNull();
  });

  it('says when an existing profile was used', async () => {
    setup({
      over: (call) =>
        call.path.endsWith('/confirm')
          ? json({ conversationId: CONVERSATION, customerId: uid(70), created: false })
          : undefined,
    });
    await openDialog();
    await lookup();
    await press('Tạo khách và nhắn');
    expect(await screen.findByText('Đã dùng hồ sơ khách có sẵn.')).toBeTruthy();
    expect(push).toHaveBeenCalledWith(HREF);
  });

  it('does not confirm an empty name', async () => {
    const calls = setup();
    await openDialog();
    await lookup();
    await userEvent.clear(await nameField());
    await press('Tạo khách và nhắn');
    expect(await screen.findByText('Vui lòng nhập họ tên khách.')).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
  });

  it.each([
    [409, 'PHONE_EXISTS', /đã thuộc một khách trong spa/],
    [409, 'ZALO_IDENTITY_CONFLICT', /đã thuộc một hồ sơ khác/],
    [409, 'ZALO_LOOKUP_EXPIRED', /đã hết hạn/],
    [404, 'NOT_FOUND', /Không còn tìm thấy/],
  ])('explains a %s %s and does not resend', async (status, code, text) => {
    const calls = setup({
      over: (call) => (call.path.endsWith('/confirm') ? problem(status, code) : undefined),
    });
    await openDialog();
    await lookup();
    await press('Tạo khách và nhắn');
    expect(await screen.findByText(text)).toBeTruthy();
    expect(posts(calls)).toHaveLength(2);
    const dropped = code === 'ZALO_LOOKUP_EXPIRED' || status === 404;
    expect(screen.queryByRole('button', { name: 'Tạo khách và nhắn' }) === null).toBe(dropped);
    expect(push).not.toHaveBeenCalled();
  });

  it('reports rate_limited and sends nothing else', async () => {
    const calls = setup({
      over: (call) =>
        call.path === '/customers/zalo-lookups' ? json(lookupResult('rate_limited')) : undefined,
    });
    await openDialog();
    await lookup();
    expect(await screen.findByText(/đã hết lượt tìm trong giờ/)).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
  });

  it('sends one lookup and one confirm on double presses', async () => {
    const release: ((response: Response) => void)[] = [];
    const calls = setup({
      over: (call) =>
        call.method === 'POST'
          ? new Promise<Response>((resolve) => release.push(resolve))
          : undefined,
    });
    await openDialog();
    await screen.findByRole('radio');
    await userEvent.dblClick(lookupButton());
    expect(posts(calls)).toHaveLength(1);
    release[0]!(json(lookupResult('found')));
    await userEvent.dblClick(await screen.findByRole('button', { name: 'Tạo khách và nhắn' }));
    expect(posts(calls)).toHaveLength(2);
    release[1]!(json({ conversationId: CONVERSATION, customerId: uid(70), created: true }));
    await waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  });

  it('says when no account can be used for a lookup', async () => {
    const calls = setup({ items: [] });
    await openDialog();
    expect(await screen.findByText(/bạn được dùng để tìm/)).toBeTruthy();
    expect(posts(calls)).toEqual([]);
  });

  it('disables an account that needs a new QR scan', async () => {
    const calls = setup({ items: [account({ needsReconnect: true })] });
    await openDialog();
    expect(await screen.findByText('Cần quét lại QR')).toBeTruthy();
    expect((screen.getByRole('radio') as HTMLInputElement).disabled).toBe(true);
    await lookup();
    expect(posts(calls)).toEqual([]);
  });
});
