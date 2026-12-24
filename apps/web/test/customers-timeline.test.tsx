// @vitest-environment jsdom
// S3-18f; US-CUS-07, US-CUS-04; brainstorm §3.8; invariants 2, 7: the history and conversations tabs.
// Items are plain text; a skin/health item shows only its fixed title; no /clinical or /consents call.
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerProfile } from '../components/customers/customer-profile';
import { json, mockApi, ownerMe, renderScreen, uid, type Call } from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/khach-hang',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (keys: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(keys.map((k) => [k, SCOPE])),
});
const ID = uid(70);
const CONV1 = uid(71);
const CONV2 = uid(72);
const profile = (conversations: unknown[] = []) => ({
  id: ID,
  mergedFromId: null,
  version: 1,
  fullName: 'Nguyễn Thu Hà',
  displayName: 'Thu Hà',
  phone: '09xx xxx 567',
  birthDate: null,
  gender: 'female',
  address: null,
  source: 'zalo',
  tier: 'loyal',
  stage: 'consulting',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
  assignees: [],
  tags: [],
  customFields: {},
  identities: [],
  conversations,
  canEdit: false,
  avatarUrl: null,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
});
const NOW_ISO = new Date().toISOString();
const base = { at: NOW_ISO };
const ITEMS = [
  {
    kind: 'conversation_day',
    id: 'c1',
    ...base,
    conversationId: CONV1,
    day: '2026-11-13',
    branch: { id: uid(2), name: 'Cơ sở Q1' },
    messageCount: 4,
    firstAt: NOW_ISO,
    lastAt: NOW_ISO,
    preview: 'Chào spa',
  },
  {
    kind: 'internal_note',
    id: 'n1',
    ...base,
    conversationId: CONV1,
    author: { id: uid(5), name: 'Hoa' },
    body: '<script>alert(1)</script>',
  },
  { kind: 'clinical', id: 'k1', ...base, title: 'clinical_record_updated' },
];

function script(opts: { items?: unknown[]; conversations?: unknown[] } = {}) {
  return mockApi((call: Call) => {
    if (call.path === '/me') return json(meWith(['customer.view', 'chat.view']));
    if (call.path === `/customers/${ID}`) return json(profile(opts.conversations));
    if (call.path === `/customers/${ID}/timeline`) {
      if (call.search.includes('cursor=')) return json({ items: [], nextCursor: null });
      return json({ items: opts.items ?? ITEMS, nextCursor: 'CUR' });
    }
    return json({}, 404);
  });
}
const withMe = (keys: string[]) => (call: Call) =>
  call.path === '/me' ? json(meWith(keys)) : undefined;

describe('history tab', () => {
  it.each([
    ['walk_in', 1],
    ['booking_link', 0],
  ])('labels an appointment from %s with %i walk-in badge', async (source, count) => {
    script({
      items: [
        {
          kind: 'appointment',
          id: uid(81),
          at: '2026-11-13T02:30:00Z',
          serviceName: 'Gội đầu dưỡng sinh',
          status: 'completed',
          source,
        },
      ],
    });
    renderScreen(<CustomerProfile id={ID} />);
    await userEvent.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    await screen.findByText(/Gội đầu dưỡng sinh/);
    expect(screen.queryAllByText('Tại quầy')).toHaveLength(count);
  });

  it('renders appointment time, service and localized status, links to details and filters', async () => {
    const calls = script({
      items: [
        {
          kind: 'appointment',
          id: uid(80),
          at: '2026-11-13T02:30:00Z',
          serviceName: 'Chăm sóc da',
          source: 'staff',
          status: 'pending',
        },
      ],
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    expect(await screen.findByText('Lịch hẹn · Chăm sóc da · Chờ duyệt')).toBeTruthy();
    expect(screen.getByText('09:30').getAttribute('datetime')).toBe('2026-11-13T02:30:00Z');
    expect(screen.getByRole('link', { name: 'Mở lịch hẹn' }).getAttribute('href')).toBe(
      `/lich-hen?id=${uid(80)}`,
    );
    await user.selectOptions(screen.getByLabelText('Lọc'), 'Lịch hẹn');
    await waitFor(() =>
      expect(
        calls.some(
          (call) => call.path.endsWith('/timeline') && call.search.includes('kinds=appointment'),
        ),
      ).toBe(true),
    );
  });

  it('renders campaign items with and without a name, no links, server order', async () => {
    script({
      items: [
        {
          kind: 'campaign',
          id: 'cp1',
          at: NOW_ISO,
          campaignName: 'Tri an thang 11',
          status: 'sent',
        },
        {
          kind: 'campaign',
          id: 'cp2',
          at: NOW_ISO,
          campaignName: 'Tri an thang 11',
          status: 'failed',
        },
        { kind: 'campaign', id: 'cp3', at: NOW_ISO, campaignName: null, status: 'sent' },
        { kind: 'campaign', id: 'cp4', at: NOW_ISO, campaignName: null, status: 'failed' },
        {
          kind: 'appointment',
          id: uid(81),
          at: NOW_ISO,
          serviceName: 'Chăm sóc da',
          source: 'staff',
          status: 'pending',
        },
      ],
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    expect(await screen.findByText('Campaign · Tri an thang 11 · Đã gửi')).toBeTruthy();
    expect(screen.getByText('Campaign · Tri an thang 11 · Gửi lỗi')).toBeTruthy();
    expect(screen.getByText('Campaign · Đã gửi')).toBeTruthy();
    expect(screen.getByText('Campaign · Gửi lỗi')).toBeTruthy();
    expect(screen.queryByText(/null|undefined/)).toBeNull();
    const text = document.body.textContent ?? '';
    expect(text.indexOf('Campaign · Gửi lỗi')).toBeLessThan(text.indexOf('Lịch hẹn · Chăm sóc da'));
    expect(screen.getAllByRole('link', { name: 'Mở lịch hẹn' })).toHaveLength(1);
    expect(screen.queryByRole('link', { name: 'Mở hộp chat' })).toBeNull();
  });

  it('renders return and conversion items as sentences, no links', async () => {
    const returned = { kind: 'order_return', at: NOW_ISO, itemName: 'Serum', quantity: 2 };
    const conversion = {
      kind: 'package_conversion',
      at: NOW_ISO,
      serviceName: 'Chăm sóc da',
      packageTitle: 'Gói 10 buổi',
      sessions: 3,
      valueVnd: 300_000,
    };
    script({
      items: [
        { ...returned, id: 'r1', valueVnd: 150_000, handling: 'restock' },
        { ...returned, id: 'r2', valueVnd: 0, handling: 'discard' },
        { ...returned, id: 'r3', itemName: 'Massage', valueVnd: 80_000, handling: null },
        { ...conversion, id: 'q1', action: 'converted' },
        { ...conversion, id: 'q2', action: 'reversed' },
      ],
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    for (const sentence of [
      'Trả 2 Serum, nhập lại kho · 150.000đ',
      'Trả 2 Serum, hủy hàng · 0đ',
      'Trả dịch vụ Massage × 2 · 80.000đ',
      'Quy đổi 3 buổi Chăm sóc da (Gói 10 buổi) thành số dư 300.000đ',
      'Hoàn quy đổi 3 buổi Chăm sóc da (Gói 10 buổi) · 300.000đ',
    ]) {
      expect(await screen.findByText(sentence)).toBeTruthy();
    }
    expect(screen.queryByRole('link', { name: 'Mở hộp chat' })).toBeNull();
  });

  it('filters by campaign and shows the empty sentence', async () => {
    const calls = mockApi((call: Call) => {
      if (call.path === '/me') return json(meWith(['customer.view', 'chat.view']));
      if (call.path === `/customers/${ID}`) return json(profile());
      if (call.path === `/customers/${ID}/timeline`) {
        return json({
          items: call.search.includes('kinds=campaign') ? [] : ITEMS,
          nextCursor: null,
        });
      }
      return json({}, 404);
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    await user.selectOptions(await screen.findByLabelText('Lọc'), 'Campaign');
    await waitFor(() =>
      expect(
        calls.some((c) => c.path.endsWith('/timeline') && c.search.includes('kinds=campaign')),
      ).toBe(true),
    );
    expect(calls.some((c) => c.search.includes('kinds=appointment'))).toBe(false);
    expect(await screen.findByText('Chưa có hoạt động nào.')).toBeTruthy();
  });

  it('omits an unrecognized appointment status and keeps the detail link', async () => {
    script({
      items: [
        {
          kind: 'appointment',
          id: uid(80),
          ...base,
          serviceName: 'Chăm sóc da',
          status: 'x',
          source: 'staff',
        },
      ],
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    expect(await screen.findByText('Lịch hẹn · Chăm sóc da')).toBeTruthy();
    expect(screen.queryByText(/· x$/)).toBeNull();
    expect(screen.getByRole('link', { name: 'Mở lịch hẹn' })).toBeTruthy();
  });

  it('asks for 30 without kinds, filters, pages by cursor and shows plain text', async () => {
    const calls = script();
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    expect(await screen.findByText(/<script>alert\(1\)<\/script>/)).toBeTruthy();
    const first = calls.find((c) => c.path.endsWith('/timeline') && !c.search.includes('kinds'));
    expect(first?.search).toContain('limit=30');
    expect(screen.getByText('Cập nhật hồ sơ da')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'Mở hộp chat' });
    expect(link.getAttribute('href')).toBe(`/hop-chat/${CONV1}`);
    await user.selectOptions(screen.getByLabelText('Lọc'), 'notes');
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            c.search.includes('kinds=internal_note%2Ccustomer_note') ||
            c.search.includes('kinds=internal_note,customer_note'),
        ),
      ).toBe(true),
    );
    await user.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=CUR'))).toBe(true));
    expect(calls.some((c) => /clinical|consents/.test(c.path))).toBe(false);
  });

  it('has no chat link without chat.view', async () => {
    mockApi((call) => {
      const me = withMe(['customer.view'])(call);
      if (me) return me;
      if (call.path === `/customers/${ID}`) return json(profile());
      return json({ items: ITEMS.slice(0, 1), nextCursor: null });
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    await screen.findByText(/Hội thoại Zalo/);
    expect(screen.queryByRole('link', { name: 'Mở hộp chat' })).toBeNull();
  });

  it('shows the empty sentence', async () => {
    script({ items: [] });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Lịch sử' }));
    expect(await screen.findByText('Chưa có hoạt động nào.')).toBeTruthy();
  });
});

describe('conversations tab', () => {
  const convo = (id: string, lastMessageAt: string, status: string) => ({
    id,
    branchId: uid(2),
    channelAccountId: uid(40),
    lastMessageAt,
    status,
  });

  it('lists conversations newest first with links and calls nothing else', async () => {
    const calls = script({
      conversations: [
        convo(CONV1, '2026-11-01T03:00:00Z', 'done'),
        convo(CONV2, '2026-11-10T03:00:00Z', 'open'),
      ],
    });
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    const tab = await screen.findByRole('tab', { name: 'Hội thoại' });
    // The overview tab (S3-18c) already loads notes; the conversations tab must add no call.
    await waitFor(() => expect(calls.some((c) => c.path.endsWith('/timeline'))).toBe(true));
    const before = calls.length;
    await user.click(tab);
    const links = await screen.findAllByRole('link', { name: 'Mở hộp chat' });
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      `/hop-chat/${CONV2}`,
      `/hop-chat/${CONV1}`,
    ]);
    expect(screen.getAllByText('Zalo · Cơ sở Q1')).toHaveLength(2);
    expect(calls.slice(before).filter((c) => !c.path.endsWith('/portal'))).toEqual([]);
  });

  it('shows the empty sentence', async () => {
    script();
    const user = userEvent.setup();
    renderScreen(<CustomerProfile id={ID} />);
    await user.click(await screen.findByRole('tab', { name: 'Hội thoại' }));
    expect(await screen.findByText('Không có hội thoại trong phạm vi của bạn.')).toBeTruthy();
  });
});
