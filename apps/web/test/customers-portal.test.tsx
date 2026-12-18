// @vitest-environment jsdom
// S11-06b; invariants 2, 7: the portal staff card. Permission checks are display only; the one-time
// counter code lives in the dialog's state and never in the query cache, storage, URL, toast or log.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PortalCard } from '../components/customers/portal-card';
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

beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof SCOPE>) => ({ ...ownerMe, permissions });
const owner = meWith({ 'customer.portal_invite': SCOPE, 'customer.view': SCOPE });
const viewer = meWith({ 'customer.view': SCOPE });
const ID = uid(70);
const PHONE = { identityId: uid(201), masked: '09xx xxx 123' };
const OTHER_PHONE = { identityId: uid(202), masked: '09xx xxx 456' };
const CODE_PATH = `/customers/${ID}/portal/code`;
const PORTAL_PATH = `/customers/${ID}/portal`;
const REVOKE_PATH = `/customers/${ID}/portal/revoke`;

const statusOf = (over: Record<string, unknown> = {}) => ({
  state: 'available',
  hasAccount: false,
  used: false,
  lastLoginAt: null,
  liveSessions: 0,
  phones: [PHONE],
  ...over,
});

const CODE_ID_1 = '018f3a2b-4c5d-7e6f-8a9b-c1d2e3f4a5b6';
const CODE_ID_2 = '018f3a2b-4c5d-7e6f-8a9b-c2d3e4f5a6b7';

const codeOf = (codeId: string, over: Record<string, unknown> = {}, expiresInMs = 15 * 60_000) => ({
  codeId,
  masked: 'XXXXXX',
  purpose: 'register',
  expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
  phoneMasked: PHONE.masked,
  ...over,
});

interface Options {
  me?: unknown;
  portal?: (c: Call) => Response | undefined;
  code?: (c: Call, n: number) => Response | undefined;
  revoke?: (c: Call) => Response | undefined;
  reveal?: (c: Call) => Response | undefined;
}

function setup(options: Options = {}) {
  let codes = 0;
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? owner);
    if (c.method === 'GET' && c.path === PORTAL_PATH)
      return options.portal ? options.portal(c) : json(statusOf());
    if (c.method === 'POST' && c.path === CODE_PATH) {
      codes += 1;
      return options.code ? options.code(c, codes) : json(codeOf(CODE_ID_1), 201);
    }
    if (c.method === 'POST' && c.path.endsWith('/reveal')) return options.reveal?.(c);
    if (c.method === 'POST' && c.path === REVOKE_PATH)
      return options.revoke ? options.revoke(c) : json({ revoked: 2 });
    return undefined;
  });
}

const renderCard = (client?: QueryClient) => renderScreen(<PortalCard customerId={ID} />, client);

const openCodeDialog = async () => {
  await userEvent.click(await screen.findByRole('button', { name: 'Cấp mã/QR' }));
  return screen.findByRole('dialog', { name: 'Mã xác minh tại quầy' });
};

const codeCalls = (calls: Call[]) =>
  calls.filter((c) => c.method === 'POST' && c.path === CODE_PATH);
const portalReads = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === PORTAL_PATH);

describe('portal card', () => {
  it('does not ask for the portal without customer.portal_invite', async () => {
    const calls = setup({ me: viewer });
    renderCard();
    await waitFor(() => expect(calls.some((c) => c.path === '/me')).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(portalReads(calls)).toEqual([]);
    expect(screen.queryByRole('heading', { name: 'App khách hàng' })).toBeNull();
  });

  it.each([
    ['never used', { used: false, lastLoginAt: null }, 'Chưa dùng app'],
    [
      'used with a last login',
      { used: true, lastLoginAt: '2026-11-03T02:00:00.000Z' },
      'Đã dùng · đăng nhập gần nhất 03/11/2026',
    ],
    ['used without a last login', { used: true, lastLoginAt: null }, 'Đã dùng app'],
  ] as const)('shows the app status (%s)', async (_name, fields, text) => {
    setup({ portal: () => json(statusOf(fields)) });
    renderCard();
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'App khách hàng' })).toBeTruthy();
  });

  it.each([
    ['disabled', (): Response | undefined => json(statusOf({ state: 'disabled' }))],
    ['suspended', (): Response | undefined => json(statusOf({ state: 'suspended' }))],
    ['403', (): Response | undefined => problem(403, 'PERMISSION_DENIED')],
    ['404', (): Response | undefined => problem(404, 'NOT_FOUND')],
    ['unscripted 204', (): Response | undefined => undefined],
  ] as const)('collapses on %s without throwing', async (_name, response) => {
    const calls = setup({ portal: response });
    renderCard();
    await waitFor(() => expect(portalReads(calls)).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole('heading', { name: 'App khách hàng' })).toBeNull();
  });

  it('shows issue always and revoke only when there are live sessions', async () => {
    setup({ portal: () => json(statusOf({ liveSessions: 0 })) });
    renderCard();
    expect(await screen.findByRole('button', { name: 'Cấp mã/QR' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đăng xuất app khách' })).toBeNull();
  });

  it('confirms revoke, posts once, toasts the count and refetches the status', async () => {
    const calls = setup({ portal: () => json(statusOf({ liveSessions: 2 })) });
    renderCard();
    await userEvent.click(await screen.findByRole('button', { name: 'Đăng xuất app khách' }));
    expect(screen.queryByText('Mọi thiết bị của khách bị đăng xuất ngay.')).toBeTruthy();
    expect(calls.filter((c) => c.path === REVOKE_PATH)).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.method === 'POST' && c.path === REVOKE_PATH)).toHaveLength(1),
    );
    expect(await screen.findByText('Đã đăng xuất 2 phiên app khách.')).toBeTruthy();
    await waitFor(() => expect(portalReads(calls).length).toBeGreaterThan(1));
    expect(screen.queryByRole('dialog', { name: 'Đăng xuất khách khỏi app?' })).toBeNull();
  });

  it('keeps the revoke dialog open with the generic sentence on 500', async () => {
    setup({
      portal: () => json(statusOf({ liveSessions: 2 })),
      revoke: () => problem(500, 'INTERNAL_ERROR'),
    });
    renderCard();
    await userEvent.click(await screen.findByRole('button', { name: 'Đăng xuất app khách' }));
    await userEvent.click(screen.getByRole('button', { name: 'Đăng xuất' }));
    const dialog = await screen.findByRole('dialog', { name: 'Đăng xuất khách khỏi app?' });
    expect(await within(dialog).findByText('Không thực hiện được. Thử lại.')).toBeTruthy();
    expect(dialog.hasAttribute('open')).toBe(true);
  });
});

describe('counter code dialog', () => {
  it.each([
    [false, 'Đăng ký tài khoản app', 'register'],
    [true, 'Đặt lại mật khẩu', 'reset'],
  ] as const)('derives purpose from hasAccount=%s', async (hasAccount, purposeText, purpose) => {
    const calls = setup({ portal: () => json(statusOf({ hasAccount })) });
    renderCard();
    const dialog = await openCodeDialog();
    expect(within(dialog).getByText(purposeText)).toBeTruthy();
    expect(within(dialog).getByText(PHONE.masked)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    await waitFor(() => expect(codeCalls(calls)).toHaveLength(1));
    expect(codeCalls(calls)[0]?.body).toEqual({ purpose });
  });

  it('uses a select for several phones and sends the chosen identity', async () => {
    const calls = setup({ portal: () => json(statusOf({ phones: [PHONE, OTHER_PHONE] })) });
    renderCard();
    const dialog = await openCodeDialog();
    const select = within(dialog).getByLabelText('SĐT đã kiểm');
    expect(select.tagName).toBe('SELECT');
    await userEvent.selectOptions(select, OTHER_PHONE.identityId);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    await waitFor(() => expect(codeCalls(calls)).toHaveLength(1));
    expect(codeCalls(calls)[0]?.body).toEqual({
      purpose: 'register',
      phoneIdentityId: OTHER_PHONE.identityId,
    });
  });

  it('warns and blocks create when the customer has no phone', async () => {
    const calls = setup({ portal: () => json(statusOf({ phones: [] })) });
    renderCard();
    const dialog = await openCodeDialog();
    expect(within(dialog).getByText('Hồ sơ chưa có SĐT hợp lệ nên chưa cấp được mã.')).toBeTruthy();
    const create = within(dialog).getByRole('button', { name: 'Tạo mã' });
    expect(create.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(create);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(codeCalls(calls)).toEqual([]);
  });

  it('shows the masked code, focuses it and links to the app without any code', async () => {
    setup({ code: () => json(codeOf(CODE_ID_1), 201) });
    renderCard();
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();
    await waitFor(() =>
      expect(document.activeElement).toBe(within(dialog).getByText('XXXXXX').closest('p')),
    );
    expect(
      within(dialog).getByText('Mã quầy hạn 15 phút. Mã chỉ hiện khi người có quyền bấm Xem mã.'),
    ).toBeTruthy();
    expect(within(dialog).getByText('Mã này liên kết đúng hồ sơ đang mở.')).toBeTruthy();
    expect(within(dialog).getByText('Link app khách')).toBeTruthy();
    const link = within(dialog).getByRole('link', {
      name: `${window.location.origin}/khach/`,
    });
    expect(link.getAttribute('href')).toBe(`${window.location.origin}/khach/`);
    expect(link.textContent).not.toMatch(/\d{6}/);
    expect(dialog.textContent).not.toMatch(/\d{6}/);
  });

  it('asks before replacing a code; cancel sends nothing and confirm posts again', async () => {
    const calls = setup({
      code: (_c, n) => json(codeOf(n === 1 ? CODE_ID_1 : CODE_ID_2), 201),
    });
    renderCard();
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã mới' }));
    const cancelDialog = await screen.findByRole('dialog', { name: 'Tạo mã mới?' });
    expect(within(cancelDialog).getByText('Tạo mã mới sẽ vô hiệu mã cũ.')).toBeTruthy();
    await userEvent.click(within(cancelDialog).getByRole('button', { name: 'Hủy' }));
    expect(codeCalls(calls)).toHaveLength(1);
    expect(within(dialog).getByText('XXXXXX')).toBeTruthy();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã mới' }));
    const sure = await screen.findByRole('dialog', { name: 'Tạo mã mới?' });
    await userEvent.click(within(sure).getByRole('button', { name: 'Tạo mã mới' }));
    await waitFor(() => expect(codeCalls(calls)).toHaveLength(2));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();
    expect(dialog.textContent).not.toMatch(/\d{6}/);
  });

  it('keeps the card and the open code dialog when a status refetch fails', async () => {
    let failStatus = false;
    const calls = setup({
      portal: () => (failStatus ? problem(500, 'INTERNAL_ERROR') : json(statusOf())),
      code: () => json(codeOf(CODE_ID_1), 201),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderCard(client);
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();
    failStatus = true;
    await act(() => client.invalidateQueries({ queryKey: ['customers', 'portal', ID] }));
    await waitFor(() => expect(portalReads(calls).length).toBeGreaterThan(1));
    expect(screen.getByRole('heading', { name: 'App khách hàng' })).toBeTruthy();
    const openDialog = screen.getByRole('dialog', { name: 'Mã xác minh tại quầy' });
    expect(openDialog.hasAttribute('open')).toBe(true);
    expect(within(openDialog).getByText('XXXXXX')).toBeTruthy();
  });

  it('drops the code on close and reopen, and never caches or stores it', async () => {
    setup({ code: () => json(codeOf(CODE_ID_1), 201) });
    window.localStorage.setItem('seed', 'x');
    window.sessionStorage.setItem('seed', 'x');
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderCard(client);
    let dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();

    const cached = JSON.stringify([
      ...client
        .getQueryCache()
        .getAll()
        .map((query) => query.state),
      ...client
        .getMutationCache()
        .getAll()
        .map((mutation) => mutation.state),
    ]);
    // Query state carries timestamps (dataUpdatedAt) and uuids (codeId, ids) whose digit runs are not
    // secrets; strip those, then any remaining 6-digit run would be a leaked code.
    const withoutIds = (text: string) =>
      text
        .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '')
        .replace(/\b\d{10,}\b/g, '');
    expect(withoutIds(cached)).not.toMatch(/\d{6}/);
    const local = JSON.stringify({ ...window.localStorage });
    const session = JSON.stringify({ ...window.sessionStorage });
    expect(withoutIds(local)).not.toMatch(/\d{6}/);
    expect(withoutIds(session)).not.toMatch(/\d{6}/);
    expect(withoutIds(window.location.href)).not.toMatch(/\d{6}/);

    act(() => (dialog as HTMLDialogElement).close());
    await waitFor(() => expect(screen.queryByText('XXXXXX')).toBeNull());
    dialog = await openCodeDialog();
    expect(within(dialog).queryByText('XXXXXX')).toBeNull();

    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Đóng' }));
    await waitFor(() => expect(screen.queryByText('XXXXXX')).toBeNull());
  });

  it('expires the code after 15 minutes and announces the warning', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const base = new Date('2026-11-03T02:00:00.000Z').getTime();
    vi.setSystemTime(base);
    setup({
      code: () =>
        json(
          {
            ...codeOf(CODE_ID_1),
            expiresAt: new Date(base + 15 * 60_000).toISOString(),
          },
          201,
        ),
    });
    renderCard();
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('XXXXXX')).toBeTruthy();
    expect(within(dialog).getByText('Còn lại 15:00')).toBeTruthy();

    vi.setSystemTime(base + 15 * 60_000 + 1000);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await waitFor(() => expect(screen.queryByText('XXXXXX')).toBeNull());
    const notice = await screen.findByRole('status');
    expect(notice.textContent).toContain('Mã đã hết hạn. Tạo mã mới nếu cần.');
  });

  it.each([
    ['PORTAL_CUSTOMER_NO_PHONE', 'Khách chưa có số điện thoại hợp lệ.'],
    ['PORTAL_PHONE_REQUIRED', 'Chọn số điện thoại cần cấp mã.'],
    ['PORTAL_CODE_NOT_APPLICABLE', 'Trạng thái tài khoản app không cho cấp mã này.'],
  ] as const)('maps 409 %s', async (code, sentence) => {
    setup({ code: () => problem(409, code) });
    renderCard();
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText(sentence)).toBeTruthy();
  });

  it('maps 429', async () => {
    setup({ code: () => problem(429, 'TOO_MANY_REQUESTS') });
    renderCard();
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('Cấp mã quá nhiều lần. Thử lại sau.')).toBeTruthy();
  });

  it.each([403, 404])('maps %i as unavailable and refetches the status', async (status) => {
    const calls = setup({
      code: () => problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'),
    });
    renderCard();
    const dialog = await openCodeDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    expect(await within(dialog).findByText('App khách hàng hiện không dùng được.')).toBeTruthy();
    await waitFor(() => expect(portalReads(calls).length).toBeGreaterThan(1));
  });
});

describe('portal code reveal in the dialog (S24-03b2)', () => {
  const REVEAL_PATH = `/customers/${ID}/portal/code/${CODE_ID_1}/reveal`;
  const REVEALED = '482913';
  const viewerOwner = meWith({
    'customer.portal_invite': SCOPE,
    'customer.view': SCOPE,
    'customer.portal_code_view': SCOPE,
  });
  const revealCalls = (calls: Call[]) => calls.filter((c) => c.path === REVEAL_PATH);
  const reveal = () =>
    json({ code: REVEALED, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  const issue = async (dialog: HTMLElement) => {
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tạo mã' }));
    await within(dialog).findByText('XXXXXX');
  };

  it('offers Xem mã only with customer.portal_code_view and calls nothing before the click', async () => {
    const calls = setup({ me: viewerOwner, reveal });
    renderCard();
    const dialog = await openCodeDialog();
    await issue(dialog);
    const open = await within(dialog).findByRole('button', { name: 'Xem mã' });
    expect(revealCalls(calls)).toEqual([]);
    expect(dialog.textContent).not.toMatch(/\d{6}/);
    await userEvent.click(open);
    expect(await within(dialog).findByText(REVEALED)).toBeTruthy();
    expect(within(dialog).getByText('XXXXXX')).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Sao chép mã' })).toBeTruthy();
    expect(revealCalls(calls)).toHaveLength(1);
  });

  it('shows no Xem mã and makes no reveal call without the permission', async () => {
    const calls = setup({ reveal });
    renderCard();
    const dialog = await openCodeDialog();
    await issue(dialog);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(within(dialog).queryByRole('button', { name: 'Xem mã' })).toBeNull();
    expect(revealCalls(calls)).toEqual([]);
  });

  it('forgets the revealed code when the dialog closes and reopens', async () => {
    setup({ me: viewerOwner, reveal });
    renderCard();
    let dialog = await openCodeDialog();
    await issue(dialog);
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Xem mã' }));
    await within(dialog).findByText(REVEALED);
    await userEvent.keyboard('{Escape}');
    await waitFor(() =>
      expect(screen.queryByRole('dialog', { name: 'Mã xác minh tại quầy' })).toBeNull(),
    );
    dialog = await openCodeDialog();
    expect(dialog.textContent).not.toContain(REVEALED);
    expect(within(dialog).queryByText('XXXXXX')).toBeNull();
  });

  it.each([
    [409, 'PORTAL_CODE_UNAVAILABLE', 'Mã đã hết hạn hoặc đã được thay.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền xem mã hoặc mã không còn tồn tại.'],
  ] as const)('shows a message and no code on reveal %s', async (status, code, sentence) => {
    setup({ me: viewerOwner, reveal: () => problem(status, code) });
    renderCard();
    const dialog = await openCodeDialog();
    await issue(dialog);
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Xem mã' }));
    await waitFor(() => expect(dialog.textContent).toMatch(new RegExp(sentence.slice(0, 12))));
    expect(dialog.textContent).not.toContain(REVEALED);
  });

  it('drops the revealed code and Xem mã with the result after 15 minutes', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const base = new Date('2026-11-03T02:00:00.000Z').getTime();
    vi.setSystemTime(base);
    setup({
      me: viewerOwner,
      code: () =>
        json({ ...codeOf(CODE_ID_1), expiresAt: new Date(base + 15 * 60_000).toISOString() }, 201),
      reveal: () => json({ code: REVEALED, expiresAt: new Date(base + 15 * 60_000).toISOString() }),
    });
    renderCard();
    const dialog = await openCodeDialog();
    await issue(dialog);
    await userEvent.click(await within(dialog).findByRole('button', { name: 'Xem mã' }));
    await within(dialog).findByText(REVEALED);
    vi.setSystemTime(base + 15 * 60_000 + 1000);
    await act(() => vi.advanceTimersByTimeAsync(1000));
    await waitFor(() => expect(screen.queryByText(REVEALED)).toBeNull());
    expect(screen.queryByRole('button', { name: 'Xem mã' })).toBeNull();
  });
});
