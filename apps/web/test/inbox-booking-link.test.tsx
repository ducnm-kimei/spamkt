// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { CustomerPanel } from '../components/inbox/customer-panel';
import { ApiError } from '../lib/api/client';
import type { components } from '../lib/api/schema';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(60);
const PATH = `/conversations/${ID}/booking-link`;
const BRANCHES = `${PATH}/branches`;
const SETTINGS = '/tenant/booking';
const B1 = { id: uid(91), name: 'Quận 1' };
const B2 = { id: uid(92), name: 'Thảo Điền' };
const BODY_ONE =
  'Gửi cho khách link đặt lịch của cơ sở Quận 1 qua Zalo này. Link có hiệu lực 7 ngày.';
const PICK = 'Chọn cơ sở cho link đặt lịch';
const SENT = 'Đã gửi link đặt lịch.';
const SECRET = 'https://spa.example.test/dat-lich/token-fixture';
const REQUIRED = ['appointment.create', 'chat.send', 'customer.view'];
const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const conversation: components['schemas']['ConversationDetailDto'] = {
  id: ID,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: uid(70),
  name: 'Thu Hà',
  avatarName: 'Thu Hà',
  status: 'open',
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: '2026-11-02T02:41:00.000Z',
  lastMessagePreview: null,
  lastMessageDirection: null,
  unreadCount: 0,
  statusAt: '2026-11-02T02:30:00.000Z',
  canSend: true,
  canViewRecalled: false,
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: {
    id: uid(70),
    displayName: 'Thu Hà',
    optedOut: false,
    phone: null,
  },
};

function success(status = 201) {
  return json(
    {
      link: { id: uid(80), expiresAt: '2026-11-09T02:30:00Z' },
      message: { id: uid(81), text: SECRET },
      replayed: status === 200,
    },
    status,
  );
}

function setup({
  permissions = REQUIRED,
  canSend = true,
  publicEnabled = true,
  send = () => success(),
  branches = () => json({ branches: [B1] }),
}: {
  permissions?: string[];
  canSend?: boolean;
  publicEnabled?: boolean;
  send?: () => Response | Promise<Response>;
  branches?: () => Response | Promise<Response>;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls = mockApi((call) => {
    if (call.path === '/me') {
      return json({
        ...ownerMe,
        permissions: Object.fromEntries(permissions.map((key) => [key, SCOPE])),
      });
    }
    if (call.path === SETTINGS) return json({ publicEnabled });
    if (call.path === PATH && call.method === 'POST') return send();
    if (call.path === BRANCHES && call.method === 'GET') return branches();
    if (call.path.endsWith('/assignees')) return json({ items: [], canAssign: false });
    if (call.path === `/conversations/${ID}/messages`) return json({ items: [], nextCursor: null });
    return undefined;
  });
  renderScreen(
    <CustomerPanel conversation={{ ...conversation, canSend }} conversationId={ID} />,
    client,
  );
  return {
    calls,
    client,
    posts: () => calls.filter((call) => call.method === 'POST'),
    branchGets: () => calls.filter((call) => call.method === 'GET' && call.path === BRANCHES),
  };
}

const button = () => screen.findByRole('button', { name: 'Gửi link đặt lịch' });
async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await button());
  return within(await screen.findByRole('dialog', { name: 'Gửi link đặt lịch?' }));
}
// Default fixture: the account serves one branch; wait until its list has loaded.
async function confirmDialog(user: ReturnType<typeof userEvent.setup>) {
  const dialog = await openDialog(user);
  await dialog.findByText(BODY_ONE);
  return dialog;
}

it('shows the action with all required permissions and does not read booking settings', async () => {
  const { calls } = setup();
  expect(await button()).toBeTruthy();
  expect(calls.some((call) => call.path === SETTINGS)).toBe(false);
});

it.each([
  { missing: 'appointment.create', permissions: ['chat.send'], canSend: true },
  { missing: 'chat.send', permissions: ['appointment.create'], canSend: true },
  { missing: 'customer.view', permissions: ['appointment.create', 'chat.send'], canSend: true },
  { missing: 'canSend', permissions: REQUIRED, canSend: false },
])('hides the action without $missing', async ({ permissions, canSend }) => {
  const { client, branchGets } = setup({ permissions, canSend });
  await waitFor(() => expect(client.getQueryState(['me'])?.status).toBe('success'));
  expect(screen.queryByRole('button', { name: 'Gửi link đặt lịch' })).toBeNull();
  expect(branchGets()).toHaveLength(0);
});

it.each([true, false])(
  'respects publicEnabled=%s for a viewer with booking.settings',
  async (publicEnabled) => {
    const { calls, client } = setup({
      permissions: [...REQUIRED, 'booking.settings'],
      publicEnabled,
    });
    await waitFor(() =>
      expect(client.getQueryData(['settings', 'booking', 'tenant'])).toEqual({ publicEnabled }),
    );
    expect(calls.filter((call) => call.path === SETTINGS && call.method === 'GET')).toHaveLength(1);
    expect(Boolean(screen.queryByRole('button', { name: 'Gửi link đặt lịch' }))).toBe(
      publicEnabled,
    );
  },
);

it('cancels without posting', async () => {
  const { posts } = setup();
  const user = userEvent.setup();
  const dialog = await confirmDialog(user);
  expect(dialog.getByText(BODY_ONE)).toBeTruthy();
  await user.click(dialog.getByRole('button', { name: 'Hủy' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(posts()).toHaveLength(0);
});

it.each([201, 200])(
  'treats HTTP %s as success without exposing the response link',
  async (status) => {
    const { calls, client, posts } = setup({ send: () => success(status) });
    const user = userEvent.setup();
    const dialog = await confirmDialog(user);
    await user.click(dialog.getByRole('button', { name: 'Gửi link' }));
    expect(await screen.findByText(SENT)).toBeTruthy();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts()).toMatchObject([
      {
        path: PATH,
        body: {
          externalMessageId: expect.stringMatching(
            /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
          ),
          branchId: B1.id,
        },
      },
    ]);
    expect(
      calls.some((call) => call.method === 'GET' && call.path === `/conversations/${ID}/messages`),
    ).toBe(true);
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(
      JSON.stringify(
        client
          .getMutationCache()
          .getAll()
          .map(({ state }) => state.data),
      ),
    ).not.toContain(SECRET);
  },
);

it.each([
  [
    409,
    'BOOKING_DISABLED',
    'Spa chưa mở đặt lịch trực tuyến. Chủ sở hữu bật ở Cài đặt → Đặt lịch.',
  ],
  [
    422,
    'BOOKING_LINK_NOT_ALLOWED',
    'Không gửi được link đặt lịch trong nhóm hoặc hội thoại chưa có khách.',
  ],
  [403, 'FORBIDDEN', 'Bạn không có quyền gửi link đặt lịch.'],
  [404, 'NOT_FOUND', 'Không tìm thấy hội thoại.'],
  [422, 'BOOKING_LINK_BRANCH_REQUIRED', 'Chọn một cơ sở trước khi gửi.'],
])('keeps the dialog open on %s %s', async (status, code, message) => {
  setup({ send: () => problem(status, code) });
  const user = userEvent.setup();
  const dialog = await confirmDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi link' }));
  expect((await dialog.findByRole('alert')).textContent).toContain(message);
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('reopens after Escape while a pending send fails and shows the error', async () => {
  let rejectSend: ((response: Response) => void) | undefined;
  setup({
    send: () => new Promise<Response>((_resolve, reject) => (rejectSend = reject)),
  });
  const user = userEvent.setup();
  const dialog = await confirmDialog(user);
  const dialogElement = screen.getByRole('dialog') as HTMLDialogElement;
  await user.click(dialog.getByRole('button', { name: 'Gửi link' }));
  await waitFor(() => expect(rejectSend).toBeTypeOf('function'), { timeout: 800 });

  dialogElement.close();
  await waitFor(() => expect(dialogElement.open).toBe(false), { timeout: 800 });
  rejectSend?.(problem(500, 'INTERNAL_ERROR'));
  await user.click(await button());
  await waitFor(() => expect(dialogElement.open).toBe(true), { timeout: 800 });
  expect(await within(dialogElement).findByText('Chưa gửi được link. Thử lại.')).toBeTruthy();
});

it('clears a previous booking-disabled error when reopening after cancel', async () => {
  setup({ send: () => problem(409, 'BOOKING_DISABLED') });
  const user = userEvent.setup();
  let dialog = await confirmDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi link' }));
  expect(await dialog.findByText(/Spa chưa mở đặt lịch trực tuyến/)).toBeTruthy();
  await user.click(dialog.getByRole('button', { name: 'Hủy' }));

  dialog = await confirmDialog(user);
  expect(dialog.queryByRole('alert')).toBeNull();
});

it('reuses the key on retry and rotates it after a successful send', async () => {
  let attempts = 0;
  const { posts } = setup({
    send: () => (++attempts === 1 ? problem(500, 'INTERNAL_ERROR') : success()),
  });
  const user = userEvent.setup();
  const dialog = await confirmDialog(user);
  const confirm = dialog.getByRole('button', { name: 'Gửi link' });
  await user.click(confirm);
  await dialog.findByText('Chưa gửi được link. Thử lại.');
  await user.click(confirm);
  await screen.findByText(SENT);
  const next = await confirmDialog(user);
  await user.click(next.getByRole('button', { name: 'Gửi link' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  const keys = posts().map((call) => call.body.externalMessageId);
  expect(keys).toHaveLength(3);
  expect(keys[0]).toBe(keys[1]);
  expect(keys[1]).not.toBe(keys[2]);
});

it.each([
  [new ApiError(403, null, ''), 'forbidden'],
  [new ApiError(404, null, ''), 'notFound'],
  [new ApiError(409, null, '', 'BOOKING_DISABLED'), 'disabled'],
  [new ApiError(422, null, '', 'BOOKING_LINK_NOT_ALLOWED'), 'notAllowed'],
  [new ApiError(422, null, '', 'BOOKING_LINK_BRANCH_REQUIRED'), 'branchRequired'],
  [new ApiError(400, null, '', 'BOOKING_LINK_BRANCH_REQUIRED'), 'generic'],
  [new ApiError(409, null, '', 'CONFLICT'), 'generic'],
  [new ApiError(422, null, '', 'BOOKING_DISABLED'), 'generic'],
  [new Error('offline'), 'generic'],
])('maps %s to %s', async (error, key) => {
  const { bookingLinkErrorOf } = await import('../lib/inbox/booking-link');
  expect(bookingLinkErrorOf(error)).toBe(key);
});

it('asks for a branch when the Zalo account serves several and sends the chosen one', async () => {
  const { posts } = setup({ branches: () => json({ branches: [B1, B2] }) });
  const user = userEvent.setup();
  const dialog = await openDialog(user);
  const group = await dialog.findByRole('group', { name: PICK });
  const radios = within(group).getAllByRole('radio');
  expect(radios.map((radio) => (radio as HTMLInputElement).name)).toEqual([
    'booking-link-branch',
    'booking-link-branch',
  ]);
  expect(within(group).getByRole('radio', { name: B1.name })).toBeTruthy();
  const confirm = dialog.getByRole('button', { name: 'Gửi link' });
  expect(confirm.getAttribute('aria-disabled')).toBe('true');
  await user.click(confirm);
  expect(posts()).toHaveLength(0);

  await user.click(within(group).getByRole('radio', { name: B2.name }));
  expect(confirm.getAttribute('aria-disabled')).toBe('false');
  await user.click(confirm);
  expect(await screen.findByText(SENT)).toBeTruthy();
  expect(posts()).toMatchObject([{ path: PATH, body: { branchId: B2.id } }]);

  const next = await openDialog(user);
  const again = await next.findByRole('group', { name: PICK });
  expect(
    within(again)
      .getAllByRole('radio')
      .some((radio) => (radio as HTMLInputElement).checked),
  ).toBe(false);
});

it('shows not found and never posts when the conversation has no branch to offer', async () => {
  const { posts } = setup({ branches: () => problem(404, 'NOT_FOUND') });
  const user = userEvent.setup();
  const dialog = await openDialog(user);
  expect((await dialog.findByRole('alert')).textContent).toContain('Không tìm thấy hội thoại.');
  const confirm = dialog.getByRole('button', { name: 'Gửi link' });
  expect(confirm.getAttribute('aria-disabled')).toBe('true');
  await user.click(confirm);
  expect(posts()).toHaveLength(0);
});

it('keeps the confirm disabled while the branch list loads', async () => {
  setup({ branches: () => new Promise<Response>(() => undefined) });
  const user = userEvent.setup();
  const dialog = await openDialog(user);
  expect(dialog.getByText('Đang tải danh sách cơ sở…')).toBeTruthy();
  expect(dialog.getByRole('button', { name: 'Gửi link' }).getAttribute('aria-disabled')).toBe(
    'true',
  );
});

it('reloads the branch list every time the dialog opens', async () => {
  const { branchGets } = setup();
  const user = userEvent.setup();
  const dialog = await confirmDialog(user);
  expect(branchGets()).toHaveLength(1);
  await user.click(dialog.getByRole('button', { name: 'Hủy' }));
  await confirmDialog(user);
  await waitFor(() => expect(branchGets()).toHaveLength(2));
});
