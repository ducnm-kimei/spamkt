// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { CampaignReport } from '@spamkt/shared';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignDetailPage } from '../components/campaign/campaign-detail-page';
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

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me = { ...ownerMe, permissions: { 'campaign.create': ALL, 'campaign.approve': ALL } };
const ID = uid(101);
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => `/campaign/${ID}`,
  useSearchParams: () => new URLSearchParams(),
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
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-12-01T03:00:00Z'));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const detail = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Chăm sóc tháng 12',
  kind: 'drip',
  status: 'running',
  version: 5,
  branchId: uid(2),
  createdBy: uid(1),
  template: 'Chào {ten}',
  trigger: { type: 'new_customer', delayMinutes: 60 },
  steps: [{ delayDays: 0 }, { delayDays: 2 }],
  startsAt: '2026-12-01T02:30:00.000Z',
  endsAt: '2027-02-25T16:59:00.000Z',
  pauseReason: null,
  pausedBy: null,
  rejectionReason: null,
  editedSinceApproval: false,
  rulesSnapshot: null,
  recipientCounts: { pending: 10, queued: 2, sent: 20, unknown: 0, failed: 1, skipped: 3 },
  ...over,
});
const metrics: CampaignReport['totals'] = {
  expected: 170,
  sent: 102,
  unknown: {
    total: 6,
    byCode: [
      { code: 'no_code', count: 1 },
      { code: 'sdk_216', count: 3 },
      { code: 'sdk_m3', count: 2 },
    ],
  },
  failed: {
    total: 4,
    byCode: [
      { code: 'not_connected', count: 1 },
      { code: 'weird_code', count: 2 },
      { code: 'other_code', count: 1 },
    ],
  },
  skipped: { total: 8, byReason: [{ code: 'private_skip_code', count: 8 }] },
  waiting: 56,
  replied: 12,
  repliedRate: 0.118,
  bookings: 7,
  bookingsCompleted: 5,
};
const report = (over: Partial<CampaignReport> = {}): CampaignReport => ({
  campaignId: ID,
  kind: 'drip',
  timeZone: 'Asia/Ho_Chi_Minh',
  from: null,
  to: null,
  totals: metrics,
  steps: [
    { ...metrics, stepNo: 1, customersAtStep: 12 },
    { ...metrics, stepNo: 2, customersAtStep: 3 },
  ],
  ...over,
});
function setup(
  over: Record<string, unknown> = {},
  loadReport: () => Response | Promise<Response> = () => json(report()),
  meBody: unknown = me,
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(meBody);
    if (c.path === `/campaigns/${ID}`) return json(detail(over));
    if (c.path === `/campaigns/${ID}/history`) return json({ items: [] });
    if (c.path === `/campaigns/${ID}/report`) return loadReport();
    return undefined;
  });
}
const reportGets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/campaigns/${ID}/report`);
const reportBlock = () => screen.findByRole('region', { name: 'Báo cáo' });
const changeDate = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('continuous campaign detail', () => {
  it.each(['drip', 'event', 'reactivation'])(
    'shows the %s flow and shares one report GET',
    async (kind) => {
      const calls = setup({ kind });
      renderScreen(<CampaignDetailPage id={ID} />);
      const flow = await screen.findByRole('region', { name: 'Sơ đồ các bước' });
      expect(within(flow).getByText(/Khách mới/)).toBeTruthy();
      expect(within(flow).getByText('Kết thúc 25/02 · còn 86 ngày')).toBeTruthy();
      const diagram = within(flow).getByRole('list', { name: 'Sơ đồ các bước' });
      const steps = within(diagram).getAllByRole('listitem');
      expect(within(steps[0]!).getByText('Ngày 0 · Bước 1')).toBeTruthy();
      expect(await within(steps[0]!).findByText('12 khách')).toBeTruthy();
      expect(within(steps[1]!).getByText('Ngày 2 · Bước 2')).toBeTruthy();
      expect(within(steps[1]!).getByText('3 khách')).toBeTruthy();
      await screen.findByText('11,8%');
      expect(reportGets(calls)).toHaveLength(1);
    },
  );

  it('shows zero customers for an absent report step', async () => {
    setup({}, () => json(report({ steps: report().steps.slice(0, 1) })));
    renderScreen(<CampaignDetailPage id={ID} />);
    const diagram = await screen.findByRole('list', { name: 'Sơ đồ các bước' });
    const second = within(diagram).getAllByRole('listitem')[1]!;
    expect(await within(second).findByText('0 khách')).toBeTruthy();
  });

  it('omits customer counts without a report and the diagram for invalid steps', async () => {
    setup({}, () => problem(500, 'INTERNAL_ERROR'));
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByText('Không tải được dữ liệu.');
    const diagram = screen.getByRole('list', { name: 'Sơ đồ các bước' });
    expect(within(diagram).queryByText(/\d+ khách/)).toBeNull();
    cleanup();
    setup({ steps: [{ delayDays: 'bad' }] });
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByText('11,8%');
    expect(screen.queryByRole('list', { name: 'Sơ đồ các bước' })).toBeNull();
  });

  it('shows a broadcast report without a flow section', async () => {
    setup({ kind: 'broadcast' }, () => json(report({ kind: 'broadcast', steps: [] })));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('11,8%')).toBeTruthy();
    expect(screen.queryByRole('region', { name: 'Sơ đồ các bước' })).toBeNull();
    expect(await reportBlock()).toBeTruthy();
  });

  it.each([0.118, null])('shows the ten metrics in order with rate %s', async (repliedRate) => {
    setup({}, () => json(report({ totals: { ...metrics, repliedRate } })));
    renderScreen(<CampaignDetailPage id={ID} />);
    const block = await reportBlock();
    await within(block).findByText(repliedRate === null ? '—' : '11,8%');
    expect(
      within(block)
        .getAllByRole('term')
        .map((term) => [
          term.textContent,
          within(term.parentElement!).getByRole('definition').textContent,
        ]),
    ).toEqual([
      ['Dự kiến', '170'],
      ['Đã gửi', '102'],
      ['Không rõ kết quả', '6'],
      ['Lỗi', '4'],
      ['Bỏ qua', '8'],
      ['Đang chờ', '56'],
      ['Đã trả lời', '12'],
      ['Tỉ lệ trả lời', repliedRate === null ? '—' : '11,8%'],
      ['Lịch phát sinh', '7'],
      ['Đã hoàn thành', '5'],
    ]);
    expect(
      within(block).getByText(
        'Tính trên số tin đã gửi (không gồm tin không rõ kết quả), trong 72 giờ',
      ),
    ).toBeTruthy();
    expect(
      within(block).getByText('Qua link đặt lịch của campaign, trong 7 ngày sau tin'),
    ).toBeTruthy();
    expect(within(block).getByText('Giờ Việt Nam')).toBeTruthy();
  });

  it('aggregates unknown codes under translated labels and exposes no customer data', async () => {
    setup({}, () =>
      json({ ...report(), name: 'Khách bí mật', phone: '0912345678', text: 'Tin riêng' }),
    );
    renderScreen(<CampaignDetailPage id={ID} />);
    const block = await reportBlock();
    const failures = await within(block).findByRole('list', { name: 'Lỗi theo mã' });
    expect(
      within(failures)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual(['Gửi thất bại · 3', 'Zalo chưa kết nối · 1']);
    const skips = within(block).getByRole('list', { name: 'Bỏ qua theo lý do' });
    expect(within(skips).getByText('Bỏ qua · 8')).toBeTruthy();
    const unknowns = within(block).getByRole('list', { name: 'Không rõ kết quả theo mã Zalo' });
    expect(
      within(unknowns)
        .getAllByRole('listitem')
        .map((row) => row.textContent),
    ).toEqual(['Không có mã được ghi nhận · 1', 'Mã Zalo 216 · 3', 'Mã Zalo -3 · 2']);
    expect(document.body.textContent).not.toMatch(
      /sdk_|no_code|weird_code|other_code|private_skip_code|Khách bí mật|0912345678|Tin riêng/,
    );
    // The replies tab is a label, not a stat.
    expect(
      screen.queryByText(/Đã xem|Phản hồi|Đặt lịch/, { ignore: 'script, style, [role="tab"]' }),
    ).toBeNull();
    expect(screen.queryByRole('button', { name: /xuất/i })).toBeNull();
    expect(screen.queryByRole('link', { name: /xuất/i })).toBeNull();
  });

  it('shows a step table with numeric rows, null customer counts and rates', async () => {
    const data = report();
    data.steps[1] = { ...data.steps[1]!, customersAtStep: null, repliedRate: null };
    setup({}, () => json(data));
    renderScreen(<CampaignDetailPage id={ID} />);
    const table = await screen.findByRole('table', { name: 'Theo bước' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual([
      'Bước',
      'Khách đang ở bước',
      'Dự kiến',
      'Đã gửi',
      'Không rõ kết quả',
      'Lỗi',
      'Bỏ qua',
      'Đang chờ',
      'Đã trả lời',
      'Lịch / Hoàn thành',
    ]);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(within(rows[0]!).getByRole('rowheader').textContent).toBe('1');
    expect(
      within(rows[0]!)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['12', '170', '102', '6', '4', '8', '56', '12 / 11,8%', '7 / 5']);
    expect(within(rows[1]!).getByText('—')).toBeTruthy();
    expect(within(rows[1]!).getByText('12 / —')).toBeTruthy();
  });

  it('omits the step table for one report step', async () => {
    setup({}, () => json(report({ steps: report().steps.slice(0, 1) })));
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByText('11,8%');
    expect(screen.queryByRole('table', { name: 'Theo bước' })).toBeNull();
  });

  it('shows an empty message for zero totals', async () => {
    const totals = {
      expected: 0,
      sent: 0,
      waiting: 0,
      replied: 0,
      repliedRate: null,
      bookings: 0,
      bookingsCompleted: 0,
      unknown: { total: 0, byCode: [] },
      failed: { total: 0, byCode: [] },
      skipped: { total: 0, byReason: [] },
    };
    setup({}, () => json(report({ totals })));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('Không có dữ liệu trong khoảng ngày này.')).toBeTruthy();
    expect(within(await reportBlock()).queryAllByRole('term')).toHaveLength(0);
  });

  it('shows the report when every result is unknown', async () => {
    const zero = { total: 0, byCode: [] };
    const totals = {
      expected: 1,
      sent: 0,
      waiting: 0,
      replied: 0,
      repliedRate: null,
      bookings: 0,
      bookingsCompleted: 0,
      unknown: { total: 1, byCode: [{ code: 'no_code', count: 1 }] },
      failed: zero,
      skipped: { total: 0, byReason: [] },
    };
    setup({}, () => json(report({ totals })));
    renderScreen(<CampaignDetailPage id={ID} />);
    const block = await reportBlock();
    expect(await within(block).findByText('Không có mã được ghi nhận · 1')).toBeTruthy();
    expect(within(block).queryByRole('list', { name: 'Lỗi theo mã' })).toBeNull();
  });

  it('does not request invalid ranges and sends both valid dates', async () => {
    const calls = setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByText('11,8%');
    expect(reportGets(calls)).toHaveLength(1);
    changeDate('Từ ngày', '2026-12-02');
    expect(screen.getByRole('note').textContent).toContain('Chọn đủ ngày bắt đầu và kết thúc.');
    changeDate('Đến ngày', '2026-12-01');
    expect(screen.getByRole('note').textContent).toContain(
      'Ngày bắt đầu phải trước ngày kết thúc.',
    );
    changeDate('Đến ngày', '2027-03-04');
    expect(screen.getByRole('note').textContent).toContain('Khoảng ngày tối đa 92 ngày.');
    expect(reportGets(calls)).toHaveLength(1);
    changeDate('Đến ngày', '2026-12-31');
    await screen.findByText('11,8%');
    expect(reportGets(calls)).toHaveLength(2);
    const query = new URLSearchParams(reportGets(calls)[1]!.search);
    expect(query.get('from')).toBe('2026-12-02');
    expect(query.get('to')).toBe('2026-12-31');
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
  });

  it.each([403, 404])(
    'hides the report on %s without an alert or zero fallback',
    async (status) => {
      const calls = setup({}, () =>
        problem(status, status === 403 ? 'PERMISSION_DENIED' : 'NOT_FOUND'),
      );
      renderScreen(<CampaignDetailPage id={ID} />);
      await screen.findByRole('heading', { level: 1 });
      await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
      expect(reportGets(calls)).toHaveLength(1);
      expect(screen.queryByRole('region', { name: 'Báo cáo' })).toBeNull();
      expect(screen.queryByRole('heading', { name: 'Báo cáo' })).toBeNull();
      expect(screen.queryAllByRole('alert')).toHaveLength(0);
      // The card summary comes from the campaign row, not from the refused report.
      const summary = screen.getAllByRole('term').map((term) => ({
        label: term.textContent,
        value: within(term.parentElement!).getByRole('definition'),
      }));
      expect(summary.map(({ label, value }) => [label, value.textContent])).toEqual([
        ['Đã gửi', '20'],
        ['Không rõ', '0'],
        ['Lỗi', '1'],
        ['Bỏ qua', '3'],
        ['Chờ', '12'],
      ]);
      // Nothing of the report itself is rendered, and its zeros are not faked.
      expect(screen.queryByRole('table', { name: 'Theo bước' })).toBeNull();
      expect(screen.queryByRole('list', { name: 'Lỗi theo mã' })).toBeNull();
      expect(screen.queryByText('11,8%')).toBeNull();
      expect(screen.queryAllByText('0')).toEqual([summary[1]!.value]);
      expect(screen.queryByText('0 khách')).toBeNull();
    },
  );

  it('shows a non-live warning on 500 and retries on request', async () => {
    let failed = true;
    const calls = setup({}, () => (failed ? problem(500, 'INTERNAL_ERROR') : json(report())));
    renderScreen(<CampaignDetailPage id={ID} />);
    const note = await screen.findByRole('note');
    expect(note.textContent).toContain('Không tải được dữ liệu.');
    expect(note.getAttribute('aria-live')).toBeNull();
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    failed = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('11,8%');
    expect(reportGets(calls)).toHaveLength(2);
  });

  it('shows a status skeleton while the report is pending', async () => {
    let release: (response: Response) => void = () => undefined;
    const calls = setup(
      {},
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    );
    renderScreen(<CampaignDetailPage id={ID} />);
    const block = await reportBlock();
    expect(within(block).getByRole('status')).toBeTruthy();
    await waitFor(() => expect(reportGets(calls)).toHaveLength(1));
    release(json(report()));
    await screen.findByText('11,8%');
    expect(within(block).queryByRole('status')).toBeNull();
  });

  it.each(['draft', 'pending_approval', 'rejected'])(
    'does not request a report for %s',
    async (status) => {
      const calls = setup({ status });
      renderScreen(<CampaignDetailPage id={ID} />);
      await screen.findByRole('heading', { level: 1 });
      expect(reportGets(calls)).toHaveLength(0);
      expect(screen.queryByRole('region', { name: 'Báo cáo' })).toBeNull();
    },
  );

  it('does not request a report for an approver of another branch', async () => {
    const calls = setup({}, undefined, {
      ...ownerMe,
      isOwner: false,
      permissions: { 'campaign.approve': { ...ALL, all: false, branchIds: [uid(3)] } },
    });
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('heading', { level: 1 });
    expect(reportGets(calls)).toHaveLength(0);
    expect(screen.queryByRole('region', { name: 'Báo cáo' })).toBeNull();
  });
});
