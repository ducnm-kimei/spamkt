// @vitest-environment jsdom
// S6-12d: recipients tab of the campaign detail page.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignDetailPage } from '../components/campaign/campaign-detail-page';
import { CampaignRecipients } from '../components/campaign/campaign-recipients';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'campaign.approve': ALL },
};
const ID = uid(101);
const replace = vi.fn();
let tab: string | null = 'nguoi-nhan';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => `/campaign/${ID}`,
  useSearchParams: () => new URLSearchParams(tab ? `tab=${tab}` : ''),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/realtime/realtime-provider', async (original) => ({
  ...(await original<object>()),
  useRealtimeSync: () => undefined,
}));
beforeEach(() => {
  polyfillDialog();
  tab = 'nguoi-nhan';
  replace.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const detail = {
  id: ID,
  name: 'Khuyến mãi tháng 12',
  kind: 'broadcast',
  status: 'running',
  version: 5,
  branchId: uid(2),
  template: 'Chào',
  startsAt: '2026-12-01T02:30:00.000Z',
  pauseReason: null,
  pausedBy: null,
  rejectionReason: null,
  editedSinceApproval: false,
  rulesSnapshot: null,
  recipientCounts: { pending: 1, queued: 0, sent: 1, unknown: 0, failed: 1, skipped: 1 },
};
const rec = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(200 + n),
  customerId: uid(300 + n),
  shortId: `s${n}`,
  name: null,
  phone: '09xx xxx 123',
  conversationId: null,
  status: 'pending',
  reasonCode: null,
  queuedAt: null,
  decidedAt: null,
  ...over,
});
const FOUR = [
  rec(1, {
    name: 'Ngọc Anh',
    status: 'sent',
    conversationId: uid(400),
    decidedAt: '2026-12-01T03:00:00.000Z',
  }),
  rec(2, { shortId: 'zk9x', status: 'skipped', reasonCode: 'open_conversation' }),
  rec(3, { status: 'failed', reasonCode: 'blocked' }),
  rec(4),
];
const isList = (path: string) => path === `/campaigns/${ID}/recipients`;
function setup(
  list: (search: string) => Response = () => json({ items: FOUR, nextCursor: null }),
  over: Record<string, unknown> = {},
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/campaigns/${ID}`) return json({ ...detail, ...over });
    if (c.path === `/campaigns/${ID}/history`) return json({ items: [] });
    if (isList(c.path)) return list(c.search);
    return undefined;
  });
}
function noExport() {
  for (const el of [...screen.queryAllByRole('button'), ...screen.queryAllByRole('link')])
    expect(el.textContent ?? '').not.toMatch(/xuất|export|csv/i);
  // The replies tab is a label: only the recipients panel is checked.
  expect(document.querySelector('[role="tabpanel"]')?.textContent).not.toMatch(
    /Đã xem|Phản hồi|Đặt lịch/,
  );
}

describe('campaign recipients tab', () => {
  it('lists recipients with labels, masked phone and no raw codes', async () => {
    const calls = setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    const table = await screen.findByRole('table', { name: 'Người nhận campaign' });
    expect(within(table).getAllByRole('row')).toHaveLength(5);
    expect(within(table).getByText('Ngọc Anh')).toBeTruthy();
    expect(within(table).getByText('Khách #zk9x')).toBeTruthy();
    expect(within(table).getAllByText('09xx xxx 123')).toHaveLength(4);
    expect(within(table).getByText('Đang có hội thoại mở')).toBeTruthy();
    expect(within(table).getByText('Khách đã chặn')).toBeTruthy();
    const pending = within(table).getAllByRole('row')[4]!;
    expect(within(pending).getAllByText('—')).toHaveLength(2);
    expect(document.body.textContent).not.toMatch(/\d{10}/);
    noExport();
    expect(
      calls.filter(
        (c) => c.path.startsWith('/campaigns') && !c.path.startsWith(`/campaigns/${ID}`),
      ),
    ).toEqual([]);
  });

  it('shows dashes and no chat link without name, phone and conversation', async () => {
    setup(() => json({ items: [rec(1, { shortId: 'zz9', phone: null })], nextCursor: null }));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('Khách #zz9')).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Mở hội thoại' })).toBeNull();
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2);
  });

  it('shows and filters recipients whose send result is unknown', async () => {
    const calls = setup(() =>
      json({ items: [rec(1, { status: 'unknown', name: 'Ngọc Anh' })], nextCursor: null }),
    );
    renderScreen(<CampaignDetailPage id={ID} />);
    const table = await screen.findByRole('table', { name: 'Người nhận campaign' });
    expect(within(table).getByText('Không rõ kết quả')).toBeTruthy();
    expect(within(table).queryByText('Đã gửi')).toBeNull();
    await userEvent.setup().selectOptions(screen.getByLabelText('Trạng thái'), 'unknown');
    await waitFor(() =>
      expect(calls.some((c) => isList(c.path) && c.search.includes('status=unknown'))).toBe(true),
    );
  });

  it('links to the conversation', async () => {
    setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    const link = await screen.findByRole('link', { name: 'Mở hội thoại' });
    expect(link.getAttribute('href')).toBe(`/hop-chat/${uid(400)}`);
  });

  it('filters by status and reason', async () => {
    const calls = setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('table');
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Trạng thái'), 'skipped');
    await user.selectOptions(screen.getByLabelText('Lý do'), 'opted_out');
    await waitFor(() =>
      expect(
        calls.some(
          (c) =>
            isList(c.path) &&
            c.search.includes('status=skipped') &&
            c.search.includes('reason=opted_out'),
        ),
      ).toBe(true),
    );
  });

  it('filters by step, keeps status and reason, resets pagination, and can select all steps', async () => {
    const calls = setup((search) =>
      json({
        items: search.includes('cursor=') ? [rec(3)] : [rec(1, { stepNo: 2 }), rec(2)],
        nextCursor: search.includes('cursor=') ? null : 'c1',
      }),
    );
    renderScreen(<CampaignRecipients campaignId={ID} stepCount={3} />);
    const table = await screen.findByRole('table');
    expect(within(table).getByRole('columnheader', { name: 'Bước' })).toBeTruthy();
    const rows = within(table).getAllByRole('row').slice(1);
    const stepCell = (row: HTMLElement) =>
      within(row)
        .getAllByRole('cell')
        .find((cell) => cell.dataset.label === 'Bước');
    expect(stepCell(rows[0]!)?.textContent).toBe('2');
    expect(stepCell(rows[1]!)?.textContent).toBe('—');
    const select = screen.getByRole('combobox', { name: 'Bước' });
    expect(
      within(select)
        .getAllByRole('option')
        .map((option) => option.textContent),
    ).toEqual(['Tất cả', 'Bước 1', 'Bước 2', 'Bước 3']);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Trạng thái'), 'skipped');
    await user.selectOptions(screen.getByLabelText('Lý do'), 'opted_out');
    await user.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=c1'))).toBe(true));
    await user.selectOptions(select, '2');
    await waitFor(() => expect(calls.some((c) => c.search.includes('step=2'))).toBe(true));
    const filtered = calls.find((c) => c.search.includes('step=2'))!;
    expect(new URLSearchParams(filtered.search).get('status')).toBe('skipped');
    expect(new URLSearchParams(filtered.search).get('reason')).toBe('opted_out');
    expect(new URLSearchParams(filtered.search).has('cursor')).toBe(false);
    await user.selectOptions(select, '');
    await waitFor(() =>
      expect(
        new URLSearchParams(calls.filter((c) => isList(c.path)).at(-1)!.search).has('step'),
      ).toBe(false),
    );
  });

  it('has no step filter or column with the default one step', async () => {
    const calls = setup();
    renderScreen(<CampaignRecipients campaignId={ID} />);
    const table = await screen.findByRole('table');
    expect(screen.queryByRole('combobox', { name: 'Bước' })).toBeNull();
    expect(within(table).queryByRole('columnheader', { name: 'Bước' })).toBeNull();
    const query = new URLSearchParams(calls.find((c) => isList(c.path))!.search);
    expect(query.has('step')).toBe(false);
  });

  it('passes the saved step count from the detail page', async () => {
    setup(undefined, { kind: 'drip', steps: [{ delayDays: 0 }, { delayDays: 2 }] });
    renderScreen(<CampaignDetailPage id={ID} />);
    const select = await screen.findByRole('combobox', { name: 'Bước' });
    expect(within(select).getAllByRole('option')).toHaveLength(3);
  });

  it('loads more by cursor without duplicates', async () => {
    const calls = setup((search) =>
      search.includes('cursor=c1')
        ? json({ items: [rec(6)], nextCursor: null })
        : json({ items: [rec(5)], nextCursor: 'c1' }),
    );
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByText('Khách #s5');
    await userEvent.setup().click(screen.getByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByText('Khách #s6')).toBeTruthy();
    expect(screen.getAllByText('Khách #s5')).toHaveLength(1);
    expect(calls.filter((c) => isList(c.path) && c.search.includes('cursor=c1'))).toHaveLength(1);
  });

  it('shows the empty state', async () => {
    setup(() => json({ items: [], nextCursor: null }));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('Không có người nhận phù hợp.')).toBeTruthy();
  });

  it('shows an alert with retry on 500', async () => {
    setup(() => problem(500, 'internal'));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });

  it('never shows an unknown reason code', async () => {
    setup(() =>
      json({
        items: [rec(1, { status: 'skipped', reasonCode: 'weird_code' })],
        nextCursor: null,
      }),
    );
    renderScreen(<CampaignDetailPage id={ID} />);
    const table = await screen.findByRole('table');
    expect(within(table).getByText('Bỏ qua', { selector: 'td' })).toBeTruthy();
    expect(document.body.textContent).not.toContain('weird_code');
  });

  it('switches tabs through the URL', async () => {
    setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    const recipients = await screen.findByRole('tab', { name: 'Người nhận' });
    expect(recipients.getAttribute('aria-selected')).toBe('true');
    await userEvent.setup().click(screen.getByRole('tab', { name: 'Tổng quan' }));
    expect(replace).toHaveBeenCalledWith(`/campaign/${ID}`, { scroll: false });
    tab = null;
  });

  it('opens the recipients tab from the overview', async () => {
    tab = null;
    setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    await userEvent.setup().click(await screen.findByRole('tab', { name: 'Người nhận' }));
    expect(replace).toHaveBeenCalledWith(`/campaign/${ID}?tab=nguoi-nhan`, { scroll: false });
  });
});
