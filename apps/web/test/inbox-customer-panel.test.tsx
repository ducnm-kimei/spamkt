// @vitest-environment jsdom
// S3-17i; US-INB-11, US-CUS-04; brainstorm §3.9; invariants 2, 7: the customer panel reads
// GET /customers/{id} and the customer_note timeline only with customer.view, edits tags by the
// server flag `canEdit`, and never touches skin/health data. The API is a scripted fetch.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CustomerPanel } from '../components/inbox/customer-panel';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meOf = (permissions: Record<string, typeof ALL>) => ({
  user: { id: uid(1), fullName: 'Lan', email: 'lan@spa.vn', phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: uid(2), name: 'Cơ sở Q1' }],
  permissions,
});
const WITH_VIEW = meOf({ 'chat.view': ALL, 'customer.view': ALL });
const WITHOUT_VIEW = meOf({ 'chat.view': ALL });

const ID = uid(60);
const CUSTOMER_ID = uid(70);
const KEPT_ID = uid(71);
const VIP = { id: uid(80), name: 'VIP', color: 'rose' };
const MOI = { id: uid(81), name: 'Mới', color: 'sky' };
const detail = {
  id: ID,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  channelAccountId: uid(40),
  threadType: 'user',
  customerId: CUSTOMER_ID,
  name: 'Chị Thu Hà',
  avatarName: 'Chị Thu Hà',
  status: 'open',
  awaitingReplySince: null,
  avatarUrl: null,
  slaOverdue: false,
  lastMessageAt: '2026-11-02T02:41:00.000Z',
  lastMessagePreview: 'Chị ơi',
  lastMessageDirection: 'inbound',
  unreadCount: 0,
  statusAt: '2026-11-02T02:30:00.000Z',
  canSend: true,
  canViewRecalled: false,
  channelAccount: { id: uid(40), displayName: 'Hoa Mai Q1', removed: false, needsReconnect: false },
  customer: {
    id: CUSTOMER_ID,
    displayName: 'Thu Hà',
    optedOut: false,
    phone: '09xx xxx 123',
  },
} as never;
const summaryOf = (canEdit: boolean, tags: unknown[] = [VIP]) => ({
  id: CUSTOMER_ID,
  fullName: 'Nguyễn Thu Hà',
  displayName: 'Thu Hà',
  nickname: null as string | null,
  customerCode: null as string | null,
  phone: '09xx xxx 123',
  tier: 'loyal',
  stage: 'consulting',
  tags: tags.map((tag) => ({ ...(tag as object), archived: false })),
  canEdit,
  avatarUrl: null,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
});
const NOTE = {
  kind: 'customer_note',
  id: 'n1',
  at: '2026-11-01T02:00:00.000Z',
  author: { id: uid(4), name: 'Quản Lý' },
  body: 'Khách thích hẹn buổi sáng, nhắn trước một ngày',
};

interface Options {
  me?: unknown;
  summary?: () => Response;
  tagWrite?: (c: Call) => Response | Promise<Response> | undefined;
}
function api(options: Options = {}) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? WITH_VIEW);
    if (c.path === `/conversations/${ID}/assignees`) return json({ items: [], canAssign: false });
    if (c.path === `/customers/${CUSTOMER_ID}`)
      return options.summary?.() ?? json(summaryOf(false));
    if (c.path === `/customers/${KEPT_ID}`) return json({ ...summaryOf(true), id: KEPT_ID });
    if (c.path === `/customers/${CUSTOMER_ID}/timeline`)
      return json({ items: [NOTE], nextCursor: null });
    if (c.path === '/customer-tags')
      return json({
        items: [VIP, MOI].map((t) => ({ ...t, archived: false, updatedAt: NOTE.at })),
      });
    if (c.path.startsWith(`/customers/${CUSTOMER_ID}/tags/`)) return options.tagWrite?.(c);
    if (c.path.startsWith(`/customers/${KEPT_ID}/tags/`)) return options.tagWrite?.(c);
    return undefined;
  });
}
const render = () => renderScreen(<CustomerPanel conversation={detail} conversationId={ID} />);
const writes = (calls: Call[]) => calls.filter((c) => c.method !== 'GET');

it('shows upcoming appointments and create with both appointment permissions', async () => {
  const calls = mockApi((call) => {
    if (call.path === '/me')
      return json(
        meOf({ 'customer.view': ALL, 'appointment.view': ALL, 'appointment.create': ALL }),
      );
    if (call.path === `/customers/${CUSTOMER_ID}/appointments`)
      return json({ items: [], nextCursor: null });
    if (call.path === `/customers/${CUSTOMER_ID}`) return json(summaryOf(false));
    if (call.path.endsWith('/timeline')) return json({ items: [], nextCursor: null });
    if (call.path.endsWith('/assignees')) return json({ items: [], canAssign: false });
    return undefined;
  });
  render();
  expect(await screen.findByText('Chưa có lịch hẹn sắp tới.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tạo lịch hẹn' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem tất cả' }).getAttribute('href')).toBe(
    `/khach-hang/${CUSTOMER_ID}`,
  );
  expect(calls.filter((call) => call.path.endsWith('/appointments'))).toHaveLength(1);
});

it('keeps the existing viewer panel without appointments requests or controls', async () => {
  const calls = api();
  render();
  await screen.findByText(NOTE.body);
  expect(screen.queryByText('Lịch hẹn sắp tới')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Tạo lịch hẹn' })).toBeNull();
  expect(calls.some((call) => call.path.endsWith('/appointments'))).toBe(false);
});

describe('CustomerPanel without customer.view', () => {
  it.each(['KTV custom (chat.view only)', 'Sale without customer.view'])(
    '%s: no /customers or /customer-tags request; panel as before',
    async () => {
      const calls = api({ me: WITHOUT_VIEW });
      render();
      expect(await screen.findByText('Thu Hà')).toBeTruthy();
      expect(await screen.findByText('09xx xxx 123')).toBeTruthy();
      await waitFor(() => expect(calls.some((c) => c.path === '/me')).toBe(true));
      expect(calls.some((c) => /^\/customer/.test(c.path))).toBe(false);
      for (const label of ['Nhãn khách hàng', 'Hạng', 'Giai đoạn', 'Ghi chú khách hàng']) {
        expect(screen.queryByText(label)).toBeNull();
      }
    },
  );
});

describe('CustomerPanel label from the conversation alone', () => {
  it('takes initials from avatarName, not from a label with a code', async () => {
    api({ me: WITHOUT_VIEW });
    const base = detail as unknown as { customer: object };
    const coded = {
      ...base,
      name: 'KH1 - Lan Anh',
      avatarName: 'Lan Anh',
      customer: { ...base.customer, displayName: 'KH1 - Lan Anh' },
    };
    renderScreen(<CustomerPanel conversation={coded as never} conversationId={ID} />);
    expect(await screen.findByRole('heading', { name: 'KH1 - Lan Anh' })).toBeTruthy();
    expect(screen.getByText('LA')).toBeTruthy();
  });
});

describe('CustomerPanel with customer.view', () => {
  it('canEdit false: tags, tier, stage and customer notes, no "Đổi nhãn"', async () => {
    api();
    render();
    expect(await screen.findByText('Nguyễn Thu Hà')).toBeTruthy();
    expect(await screen.findByText('VIP')).toBeTruthy();
    expect(screen.getByText('Nhãn khách hàng')).toBeTruthy();
    expect(screen.getByText('Hạng')).toBeTruthy();
    expect(screen.getByText('Thân thiết')).toBeTruthy();
    expect(screen.getByText('Giai đoạn')).toBeTruthy();
    expect(screen.getByText('Đang tư vấn')).toBeTruthy();
    expect(await screen.findByText('Ghi chú khách hàng')).toBeTruthy();
    expect(await screen.findByText(NOTE.body)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Đổi nhãn' })).toBeNull();
  });

  // S35-01c: `<code> - <name>` composed from the profile; initials come from the name alone.
  it('composes the code label from the profile and keeps the name initials', async () => {
    api({
      summary: () => json({ ...summaryOf(true), customerCode: 'KH1', fullName: 'Lan Anh' }),
    });
    render();
    expect(await screen.findByRole('heading', { name: 'KH1 - Lan Anh' })).toBeTruthy();
    expect(screen.getByText('LA')).toBeTruthy();
  });

  it('a profile with a code only shows the code and no initials', async () => {
    api({
      summary: () =>
        json({ ...summaryOf(true), customerCode: 'KH1', fullName: null, displayName: null }),
    });
    render();
    const heading = await screen.findByRole('heading', { name: 'KH1' });
    expect(heading.parentElement?.querySelector('[aria-hidden="true"] svg')).toBeTruthy();
  });

  it('shows the Zalo nickname before the display and full names', async () => {
    api({ summary: () => json({ ...summaryOf(true), nickname: 'Chị Út' }) });
    render();
    expect(await screen.findByText('Chị Út')).toBeTruthy();
    expect(screen.queryByText('Thu Hà')).toBeNull();
    expect(screen.queryByText('Nguyễn Thu Hà')).toBeNull();
  });

  it('reads the timeline with kinds=customer_note and limit=3 only', async () => {
    const calls = api();
    render();
    await screen.findByText(NOTE.body);
    const timeline = calls.find((c) => c.path.endsWith('/timeline'));
    expect(timeline?.search).toContain('kinds=customer_note');
    expect(timeline?.search).toContain('limit=3');
  });

  it('canEdit true: picks a tag with PUT, unpicks with DELETE', async () => {
    const calls = api({
      summary: () => json(summaryOf(true)),
      tagWrite: () => new Response(null, { status: 204 }),
    });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Đổi nhãn' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Mới' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'PUT',
      path: `/customers/${CUSTOMER_ID}/tags/${MOI.id}`,
    });
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'VIP' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(2));
    expect(writes(calls)[1]).toMatchObject({
      method: 'DELETE',
      path: `/customers/${CUSTOMER_ID}/tags/${VIP.id}`,
    });
  });

  it('404 on a tag write: toast "Chưa đổi được nhãn." and a reload of the customer', async () => {
    const calls = api({
      summary: () => json(summaryOf(true)),
      tagWrite: () => problem(404, 'NOT_FOUND'),
    });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Đổi nhãn' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Mới' }));
    expect(await screen.findByText('Chưa đổi được nhãn.')).toBeTruthy();
    await waitFor(() =>
      expect(calls.filter((c) => c.path === `/customers/${CUSTOMER_ID}`).length).toBeGreaterThan(1),
    );
  });

  it('a merged customer id: the tag write and its reload use the kept customer (profile.id)', async () => {
    const calls = api({
      summary: () => json({ ...summaryOf(true), id: KEPT_ID }),
      tagWrite: () => new Response(null, { status: 204 }),
    });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Đổi nhãn' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Mới' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'PUT',
      path: `/customers/${KEPT_ID}/tags/${MOI.id}`,
    });
  });

  it('checkboxes are disabled while a tag write is pending (no overlapping PUT)', async () => {
    let release: (r: Response) => void = () => undefined;
    const calls = api({
      summary: () => json(summaryOf(true)),
      tagWrite: () => new Promise<Response>((resolve) => (release = resolve)),
    });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Đổi nhãn' }));
    const dialog = await screen.findByRole('dialog');
    await userEvent.click(await within(dialog).findByRole('checkbox', { name: 'Mới' }));
    await waitFor(() =>
      expect(
        (within(dialog).getByRole('checkbox', { name: 'Mới' }) as HTMLInputElement).disabled,
      ).toBe(true),
    );
    await userEvent.click(within(dialog).getByRole('checkbox', { name: 'VIP' }));
    expect(writes(calls)).toHaveLength(1);
    release(new Response(null, { status: 204 }));
    await waitFor(() =>
      expect(
        (within(dialog).getByRole('checkbox', { name: 'Mới' }) as HTMLInputElement).disabled,
      ).toBe(false),
    );
  });

  it('GET /customers/<id> 404: the conversation detail alone, no error notice', async () => {
    api({ summary: () => problem(404, 'NOT_FOUND') });
    render();
    expect(await screen.findByText('Thu Hà')).toBeTruthy();
    expect(screen.getByText('09xx xxx 123')).toBeTruthy();
    expect(screen.queryByText('Cơ sở Q1')).toBeNull();
    await waitFor(() => expect(screen.queryByText('Nhãn khách hàng')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText('Hạng')).toBeNull();
  });

  it('never asks for skin/health data', async () => {
    const calls = api({ summary: () => json(summaryOf(true)) });
    render();
    await screen.findByText(NOTE.body);
    expect(calls.some((c) => /clinical|consents/.test(c.path))).toBe(false);
    expect(screen.queryByText(/sức khỏe/i)).toBeNull();
    expect(screen.queryByText(/\bda\b/i)).toBeNull();
  });
});

describe('CustomerPanel profile link', () => {
  it('with customer.view: "Xem hồ sơ khách hàng" opens /khach-hang/<id>', async () => {
    api();
    render();
    const link = await screen.findByRole('link', { name: 'Xem hồ sơ khách hàng' });
    expect(link.getAttribute('href')).toBe(`/khach-hang/${CUSTOMER_ID}`);
  });

  it('without customer.view: no link', async () => {
    api({ me: WITHOUT_VIEW });
    render();
    await screen.findByText('Hoa Mai Q1');
    expect(screen.queryByRole('link', { name: 'Xem hồ sơ khách hàng' })).toBeNull();
  });
});

describe('CustomerPanel without a primary branch', () => {
  it('shows no "Cơ sở chính" row, only the receiving Zalo account', async () => {
    api();
    render();
    await screen.findByText('Hoa Mai Q1');
    expect(screen.queryByText('Cơ sở chính')).toBeNull();
    expect(screen.queryByText('Cơ sở Q1')).toBeNull();
  });
});

describe('CustomerPanel avatar image', () => {
  const CONV_URL = 'https://files.example/conv.jpg?sig=1';
  const SUM_URL = 'https://files.example/cust.jpg?sig=2';
  const withConv = (url: string | null) => ({ ...(detail as object), avatarUrl: url }) as never;
  const renderWith = (conversation: never) =>
    renderScreen(<CustomerPanel conversation={conversation} conversationId={ID} />);

  it('uses the conversation avatarUrl', async () => {
    api();
    renderWith(withConv(CONV_URL));
    await screen.findByText(NOTE.body);
    expect(document.querySelector('img')?.getAttribute('src')).toBe(CONV_URL);
  });

  it('falls back to the customer summary avatarUrl', async () => {
    api({ summary: () => json({ ...summaryOf(false), avatarUrl: SUM_URL }) });
    renderWith(withConv(null));
    await waitFor(() => expect(document.querySelector('img')?.getAttribute('src')).toBe(SUM_URL));
  });

  it('shows no image when both are null', async () => {
    api();
    renderWith(withConv(null));
    await screen.findByText(NOTE.body);
    expect(document.querySelector('img')).toBeNull();
  });

  it('still shows the conversation image without customer.view', async () => {
    api({ me: WITHOUT_VIEW });
    renderWith(withConv(CONV_URL));
    await screen.findByText('09xx xxx 123');
    expect(document.querySelector('img')?.getAttribute('src')).toBe(CONV_URL);
  });

  it('falls back to a neutral group label, or "Khách Zalo" for 1-1, when no name is known', async () => {
    api({ summary: () => problem(404, 'NOT_FOUND') });
    const base = detail as unknown as { customer: object };
    const nameless = { ...base, name: null, customer: { ...base.customer, displayName: null } };
    const view = renderScreen(
      <CustomerPanel
        conversation={{ ...nameless, threadType: 'group' } as never}
        conversationId={ID}
      />,
    );
    expect(await screen.findByText('Nhóm chat')).toBeTruthy();
    view.unmount();
    renderScreen(<CustomerPanel conversation={nameless as never} conversationId={ID} />);
    expect(await screen.findByText('Khách Zalo')).toBeTruthy();
  });
});
