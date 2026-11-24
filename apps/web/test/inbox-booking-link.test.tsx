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
const SETTINGS = '/tenant/booking';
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
  status: 'open',
  awaitingReplySince: null,
  slaOverdue: false,
  lastMessageAt: '2026-11-02T02:41:00.000Z',
  lastMessagePreview: null,
  lastMessageDirection: null,
  unreadCount: 0,
  statusAt: '2026-11-02T02:30:00.000Z',
  canSend: true,
  canViewRecalled: false,
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false },
  customer: {
    id: uid(70),
    displayName: 'Thu Hà',
    primaryBranchId: uid(2),
    primaryBranchName: 'Cơ sở Q1',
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
}: {
  permissions?: string[];
  canSend?: boolean;
  publicEnabled?: boolean;
  send?: () => Response | Promise<Response>;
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
    if (call.path.endsWith('/assignees')) return json({ items: [], canAssign: false });
    if (call.path === `/conversations/${ID}/messages`) return json({ items: [], nextCursor: null });
    return undefined;
  });
  renderScreen(
    <CustomerPanel conversation={{ ...conversation, canSend }} conversationId={ID} />,
    client,
  );
  return { calls, client, posts: () => calls.filter((call) => call.method === 'POST') };
}

const button = () => screen.findByRole('button', { name: 'Gửi link đặt lịch' });
async function confirmDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await button());
  return within(await screen.findByRole('dialog', { name: 'Gửi link đặt lịch?' }));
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
  const { client } = setup({ permissions, canSend });
  await waitFor(() => expect(client.getQueryState(['me'])?.status).toBe('success'));
  expect(screen.queryByRole('button', { name: 'Gửi link đặt lịch' })).toBeNull();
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
  expect(
    dialog.getByText(
      'Gửi cho khách link đặt lịch qua Zalo của cơ sở này. Link có hiệu lực 7 ngày.',
    ),
  ).toBeTruthy();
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
  [new ApiError(409, null, '', 'CONFLICT'), 'generic'],
  [new ApiError(422, null, '', 'BOOKING_DISABLED'), 'generic'],
  [new Error('offline'), 'generic'],
])('maps %s to %s', async (error, key) => {
  const { bookingLinkErrorOf } = await import('../lib/inbox/booking-link');
  expect(bookingLinkErrorOf(error)).toBe(key);
});
