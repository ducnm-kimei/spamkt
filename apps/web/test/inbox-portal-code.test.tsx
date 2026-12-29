// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { PORTAL_CODE_MASK } from '@spamkt/shared';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { CustomerPanel } from '../components/inbox/customer-panel';
import type { components } from '../lib/api/schema';
import { INBOX_KEYS } from '../lib/inbox/queries';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  ownerMe,
  uid,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ID = uid(60);
const CID = uid(70);
const SEND = `/conversations/${ID}/portal-code`;
const STATUS = `/customers/${CID}/portal`;
const PHONES = `/customers/${CID}/phones`;
const P1 = { identityId: uid(81), masked: '09xx xxx 123' };
const P2 = { identityId: uid(82), masked: '09xx xxx 456' };
const SALE = ['chat.send', 'customer.portal_invite'];
const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const conversation: components['schemas']['ConversationDetailDto'] = {
  id: ID,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: CID,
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
  customer: { id: CID, displayName: 'Thu Hà', optedOut: false, phone: '0987654321' },
};
const statusOf = (over: Record<string, unknown> = {}) => ({
  state: 'available',
  hasAccount: false,
  used: false,
  lastLoginAt: null,
  liveSessions: 0,
  phones: [P1],
  ...over,
});
const issued = (delivery: string) =>
  json(
    {
      codeId: uid(90),
      expiresAt: '2026-11-02T02:46:00.000Z',
      masked: 'XXXXXX',
      delivery,
    },
    201,
  );
const messagesBody = {
  items: [
    {
      id: uid(95),
      direction: 'outbound',
      kind: 'other_device',
      text: `Mã xác minh tài khoản khách hàng của bạn là ${PORTAL_CODE_MASK}. Hạn 5 phút.`,
      createdAt: '2026-11-02T02:41:00.000Z',
    },
  ],
  nextCursor: null,
};

function setup({
  permissions = SALE,
  canSend = true,
  status = () => json(statusOf()),
  send = () => issued('sent'),
  phoneAdd = () => undefined as Response | undefined,
  threadType = 'user' as 'user' | 'group',
}: {
  permissions?: string[];
  canSend?: boolean;
  status?: () => Response;
  send?: () => Response | Promise<Response>;
  phoneAdd?: () => Response | undefined;
  threadType?: 'user' | 'group';
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const calls = mockApi((call) => {
    if (call.path === '/me') {
      return json({
        ...ownerMe,
        permissions: Object.fromEntries(permissions.map((key) => [key, SCOPE])),
      });
    }
    if (call.path === STATUS && call.method === 'GET') return status();
    if (call.path === SEND && call.method === 'POST') return send();
    if (call.path === PHONES && call.method === 'POST') return phoneAdd();
    if (call.path === '/tenant/booking') return json({ publicEnabled: false });
    if (call.path.endsWith('/assignees')) return json({ items: [], canAssign: false });
    if (call.path === `/conversations/${ID}/messages`) return json(messagesBody);
    return undefined;
  });
  renderScreen(
    <CustomerPanel conversation={{ ...conversation, canSend, threadType }} conversationId={ID} />,
    client,
  );
  return {
    calls,
    client,
    sends: () => calls.filter((call) => call.path === SEND && call.method === 'POST'),
    statusGets: () => calls.filter((call) => call.path === STATUS && call.method === 'GET'),
  };
}

const button = () => screen.findByRole('button', { name: 'Gửi mã app khách' });
async function openDialog(user: ReturnType<typeof userEvent.setup>) {
  await user.click(await button());
  return within(await screen.findByRole('dialog', { name: 'Gửi mã app khách?' }));
}

it('shows the button for sale permissions and never offers "Xem mã"', async () => {
  const user = userEvent.setup();
  setup();
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Đã gửi mã');
  expect(screen.queryByRole('button', { name: 'Xem mã' })).toBeNull();
});

it.each([
  ['chat.send', ['customer.portal_invite']],
  ['customer.portal_invite', ['chat.send']],
])('hides the button without %s and reads no portal status', async (_name, permissions) => {
  const { statusGets } = setup({ permissions });
  await screen.findByText('Thu Hà', { selector: 'h3' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('button', { name: 'Gửi mã app khách' })).toBeNull();
  expect(statusGets()).toHaveLength(0);
});

it('hides the button when canSend is false and for a group', async () => {
  const first = setup({ canSend: false });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('button', { name: 'Gửi mã app khách' })).toBeNull();
  expect(first.statusGets()).toHaveLength(0);
  cleanup();
  setup({ threadType: 'group' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('button', { name: 'Gửi mã app khách' })).toBeNull();
});

it.each([
  ['disabled', () => json(statusOf({ state: 'disabled' }))],
  ['suspended', () => json(statusOf({ state: 'suspended' }))],
  ['403', () => problem(403, 'AUTH_FORBIDDEN')],
  ['404', () => problem(404, 'NOT_FOUND')],
])('hides the button when the portal is %s', async (_name, status) => {
  const { statusGets } = setup({ status });
  await waitFor(() => expect(statusGets()).toHaveLength(1));
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('button', { name: 'Gửi mã app khách' })).toBeNull();
});

it('names the customer and the masked phone, and Hủy sends nothing', async () => {
  const user = userEvent.setup();
  const { sends } = setup();
  const dialog = await openDialog(user);
  expect(dialog.getByText(/Thu Hà/)).toBeTruthy();
  expect(dialog.getByText('09xx xxx 123')).toBeTruthy();
  expect(dialog.queryByText('0987654321')).toBeNull();
  expect(screen.getByRole('dialog', { name: 'Gửi mã app khách?' }).textContent).not.toContain(
    '0987654321',
  );
  await user.click(dialog.getByRole('button', { name: 'Hủy' }));
  expect(sends()).toHaveLength(0);
});

it.each([
  ['register', false, [P1], { purpose: 'register', confirmedCustomerId: CID }],
  ['reset', true, [P1], { purpose: 'reset', confirmedCustomerId: CID }],
  [
    'two phones',
    false,
    [P1, P2],
    { purpose: 'register', confirmedCustomerId: CID, phoneIdentityId: P1.identityId },
  ],
])('confirm sends the exact body (%s) once', async (_name, hasAccount, phones, expected) => {
  const user = userEvent.setup();
  const { sends } = setup({ status: () => json(statusOf({ hasAccount, phones })) });
  const dialog = await openDialog(user);
  const confirm = dialog.getByRole('button', { name: 'Gửi mã' });
  await user.dblClick(confirm);
  await dialog.findByText('Đã gửi mã');
  expect(sends()).toHaveLength(1);
  expect(sends()[0]?.body).toEqual(expected);
});

it('on sent shows the masked code and expiry, refreshes messages once, and never holds a code', async () => {
  const user = userEvent.setup();
  const { calls, client } = setup();
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Đã gửi mã');
  expect(dialog.getByText('XXXXXX')).toBeTruthy();
  expect(dialog.getByText(/Hạn 5 phút/)).toBeTruthy();
  await waitFor(() =>
    expect(
      calls.filter((c) => c.path === `/conversations/${ID}/messages` && c.method === 'GET'),
    ).toHaveLength(1),
  );
  await waitFor(() => expect(client.getQueryData(INBOX_KEYS.messages(ID))).toBeTruthy());
  expect(JSON.stringify(client.getQueryData(INBOX_KEYS.messages(ID)))).toContain(PORTAL_CODE_MASK);
  expect(screen.getByRole('dialog', { name: 'Gửi mã app khách?' }).innerHTML).not.toMatch(/\d{6}/);
  expect(JSON.stringify({ ...localStorage })).not.toMatch(/\d{6}/);
  expect(JSON.stringify({ ...sessionStorage })).not.toMatch(/\d{6}/);
});

it('not_sent offers a retry that posts again', async () => {
  const user = userEvent.setup();
  let n = 0;
  const { sends } = setup({ send: () => issued(n++ === 0 ? 'not_sent' : 'sent') });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Chưa gửi được, thử lại');
  await user.click(dialog.getByRole('button', { name: 'Thử lại' }));
  await dialog.findByText('Đã gửi mã');
  expect(sends()).toHaveLength(2);
});

it('unknown warns and offers no retry', async () => {
  const user = userEvent.setup();
  const { sends } = setup({ send: () => issued('unknown') });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText(/Chưa chắc đã gửi/);
  expect(dialog.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(sends()).toHaveLength(1);
});

it('without phones and without customer.edit explains and shows no input', async () => {
  const user = userEvent.setup();
  setup({ status: () => json(statusOf({ phones: [] })) });
  const dialog = await openDialog(user);
  expect(dialog.getByText('Hãy nhờ người có quyền sửa khách thêm SĐT.')).toBeTruthy();
  expect(dialog.queryByRole('textbox')).toBeNull();
});

it('with customer.edit adds the phone, refetches the status and does not send', async () => {
  const user = userEvent.setup();
  let phones: (typeof P1)[] = [];
  const { calls, sends } = setup({
    permissions: [...SALE, 'customer.edit'],
    status: () => json(statusOf({ phones })),
    phoneAdd: () => {
      phones = [P1];
      return undefined;
    },
  });
  const dialog = await openDialog(user);
  await user.type(await dialog.findByLabelText('Số điện thoại khách'), '0912345678');
  await user.click(dialog.getByRole('button', { name: 'Lưu SĐT' }));
  await dialog.findByText('09xx xxx 123');
  const add = calls.find((call) => call.path === PHONES && call.method === 'POST');
  expect(add?.body).toEqual({ phone: '0912345678' });
  expect(sends()).toHaveLength(0);
});

it.each([
  ['PHONE_EXISTS', 409, 'SĐT này đã có ở hồ sơ khác.'],
  ['VALIDATION_FAILED', 400, 'Số điện thoại không hợp lệ.'],
])('phone form maps %s', async (code, status, text) => {
  const user = userEvent.setup();
  setup({
    permissions: [...SALE, 'customer.edit'],
    status: () => json(statusOf({ phones: [] })),
    phoneAdd: () => problem(status, code),
  });
  const dialog = await openDialog(user);
  await user.type(await dialog.findByLabelText('Số điện thoại khách'), '123');
  await user.click(dialog.getByRole('button', { name: 'Lưu SĐT' }));
  await dialog.findByText(text);
});

it('409 NO_PHONE refetches the status and shows the phone form', async () => {
  const user = userEvent.setup();
  let phones = [P1];
  const { statusGets } = setup({
    permissions: [...SALE, 'customer.edit'],
    status: () => json(statusOf({ phones })),
    send: () => {
      phones = [];
      return problem(409, 'PORTAL_CUSTOMER_NO_PHONE');
    },
  });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByLabelText('Số điện thoại khách');
  expect(statusGets().length).toBeGreaterThanOrEqual(2);
});

it('409 MISMATCH shows the mismatch message', async () => {
  const user = userEvent.setup();
  setup({ send: () => problem(409, 'PORTAL_CONFIRM_MISMATCH') });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Hội thoại đã đổi khách. Mở lại rồi thử lại.');
});

it('429 with Retry-After names the seconds, without it uses the generic limit text', async () => {
  const user = userEvent.setup();
  let header: Record<string, string> = { 'Retry-After': '30' };
  setup({ send: () => problem(429, 'RATE_LIMITED', header) });
  let dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Gửi mã quá nhiều lần. Thử lại sau 30 giây.');
  cleanup();
  header = {};
  setup({ send: () => problem(429, 'RATE_LIMITED', header) });
  dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Cấp mã quá nhiều lần. Thử lại sau.');
});

it('403 shows unavailable and refetches the status', async () => {
  const user = userEvent.setup();
  const { statusGets } = setup({ send: () => problem(403, 'AUTH_FORBIDDEN') });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('App khách hàng hiện không dùng được.');
  await waitFor(() => expect(statusGets().length).toBeGreaterThanOrEqual(2));
});

it('Manager sees "Xem mã" in the sent view', async () => {
  const user = userEvent.setup();
  setup({ permissions: [...SALE, 'customer.portal_code_view'] });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByRole('button', { name: 'Xem mã' });
});

it('the result view closes with "Đóng" and masks the code for screen readers', async () => {
  const user = userEvent.setup();
  setup();
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await dialog.findByText('Đã gửi mã');
  expect(dialog.getByText('XXXXXX').getAttribute('aria-hidden')).toBe('true');
  expect(dialog.getByText('Mã đã ẩn').className).toContain('sr-only');
  expect(dialog.queryByRole('button', { name: 'Hủy' })).toBeNull();
  expect(dialog.getAllByRole('button', { name: 'Đóng' }).length).toBeGreaterThanOrEqual(1);
});

it('does not keep the old NO_PHONE error after the phone is saved', async () => {
  const user = userEvent.setup();
  let phones = [P1];
  const { sends } = setup({
    permissions: [...SALE, 'customer.edit'],
    status: () => json(statusOf({ phones })),
    send: () => {
      if (phones.length === 0) return issued('sent');
      phones = [];
      return problem(409, 'PORTAL_CUSTOMER_NO_PHONE');
    },
    phoneAdd: () => {
      phones = [P1];
      return undefined;
    },
  });
  const dialog = await openDialog(user);
  await user.click(dialog.getByRole('button', { name: 'Gửi mã' }));
  await user.type(await dialog.findByLabelText('Số điện thoại khách'), '0912345678');
  await user.click(dialog.getByRole('button', { name: 'Lưu SĐT' }));
  await dialog.findByText('09xx xxx 123');
  expect(dialog.queryByText('Khách chưa có số điện thoại hợp lệ.')).toBeNull();
  expect(dialog.queryByText('Chọn số điện thoại cần cấp mã.')).toBeNull();
  expect(sends()).toHaveLength(1);
});

it('drops a half-typed phone when the dialog is closed and reopened', async () => {
  const user = userEvent.setup();
  const { calls } = setup({
    permissions: [...SALE, 'customer.edit'],
    status: () => json(statusOf({ phones: [] })),
  });
  let dialog = await openDialog(user);
  await user.type(await dialog.findByLabelText('Số điện thoại khách'), '091234');
  await user.click(dialog.getByRole('button', { name: 'Hủy' }));
  dialog = await openDialog(user);
  expect((await dialog.findByLabelText('Số điện thoại khách')).getAttribute('value') ?? '').toBe(
    '',
  );
  expect((dialog.getByLabelText('Số điện thoại khách') as HTMLInputElement).value).toBe('');
  expect(calls.some((c) => c.path === PHONES && c.method === 'POST')).toBe(false);
});
