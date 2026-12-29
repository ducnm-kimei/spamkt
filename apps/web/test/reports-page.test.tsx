// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STATUS_ORDER } from '../lib/reports/model';
import { ReportPage } from '../components/reports/report-page';
import type { Me } from '../lib/auth/use-me';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const mocks = vi.hoisted(() => ({ search: '', replace: vi.fn() }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

const B1 = uid(2);
const B2 = uid(3);
const B3 = uid(5);
const scope = (s: Partial<{ all: boolean; branchIds: string[]; own: boolean }>) => ({
  all: false,
  branchIds: [],
  assigned: false,
  own: false,
  ...s,
});
const meOf = (permissions: Record<string, unknown>) =>
  ({
    user: { id: uid(1) },
    branches: [
      { id: B1, name: 'Cơ sở Q1' },
      { id: B2, name: 'Cơ sở Q3' },
      { id: B3, name: 'Cơ sở Q7' },
    ],
    permissions,
  }) as unknown as Me;

const metrics = (patch: Record<string, unknown> = {}) => ({
  byStatus: Object.fromEntries(STATUS_ORDER.map((s) => [s, 0])),
  customerCount: 0,
  workedMinutes: 0,
  scheduledMinutes: 0,
  noShowRate: null,
  ...patch,
});
const sources = (patch: Record<string, number> = {}) => ({
  booking_link: 0,
  staff: 0,
  customer_app: 0,
  walk_in: 0,
  ...patch,
});
const report = (patch: Record<string, unknown> = {}) => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  totals: { ...metrics(), unassignedCount: 0 },
  byBranch: [],
  byPerformer: [],
  bySource: sources(),
  ...patch,
});
const full = () =>
  report({
    totals: {
      ...metrics({
        byStatus: { ...metrics().byStatus, completed: 7, pending: 3 },
        customerCount: 5,
        workedMinutes: 5160,
        scheduledMinutes: 6000,
        noShowRate: 0.032,
      }),
      unassignedCount: 0,
    },
    byPerformer: [{ userId: uid(9), name: null, ...metrics() }],
  });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.search = '';
  mocks.replace.mockReset();
});

const reportCalls = (calls: { path: string; search: string }[]) =>
  calls.filter((c) => c.path === '/reports/appointments');
const campaignCalls = (calls: { method: string; path: string; search: string }[]) =>
  calls.filter((call) => call.path === '/reports/campaigns');

describe('ReportPage', () => {
  it('shows the forbidden page and sends no request without report.view', () => {
    const calls = mockApi(() => json(report()));
    renderScreen(<ReportPage me={meOf({})} />);
    expect(screen.getByText('Bạn chưa có quyền truy cập')).toBeTruthy();
    expect(reportCalls(calls)).toHaveLength(0);
  });

  it('sends no filter keys when the URL has none', async () => {
    const calls = mockApi(() => json(report()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText('Không có dữ liệu trong khoảng ngày này.');
    expect(reportCalls(calls)[0]?.search).toBe('');
    expect(campaignCalls(calls)).toHaveLength(0);
  });

  it('sends branch and performer from the URL', async () => {
    mocks.search = `branch=${B1}&performer=${uid(9)}`;
    const calls = mockApi(() => json(report()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText('Không có dữ liệu trong khoảng ngày này.');
    const params = new URLSearchParams(reportCalls(calls)[0]?.search);
    expect(params.get('branchIds')).toBe(B1);
    expect(params.get('performerUserId')).toBe(uid(9));
  });

  it('hides the performer select for own scope and the branch select for one branch', async () => {
    mockApi(() => json(full()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ own: true }) })} />);
    await screen.findByText('Giờ làm thực tế');
    expect(screen.queryByLabelText('Người làm')).toBeNull();
    expect(screen.queryByLabelText('Cơ sở')).toBeNull();
  });

  it('lists only the branches in scope for a branch scope', async () => {
    mockApi(() => json(full()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ branchIds: [B1, B2] }) })} />);
    await screen.findByText('Giờ làm thực tế');
    const select = screen.getByLabelText('Cơ sở');
    const options = Array.from(select.querySelectorAll('option')).map((o) => o.textContent);
    expect(options).toEqual(['Tất cả trong phạm vi', 'Cơ sở Q1', 'Cơ sở Q3']);
    expect(screen.getByLabelText('Người làm')).toBeTruthy();
  });

  it('refuses a bad range without calling the API', () => {
    mocks.search = 'from=2026-11-05&to=2026-11-01';
    const calls = mockApi(() => json(report()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    expect(screen.getByText('Ngày bắt đầu phải trước hoặc bằng ngày kết thúc.')).toBeTruthy();
    expect(reportCalls(calls)).toHaveLength(0);
  });

  it('refuses a range over 92 days', () => {
    mocks.search = 'from=2026-01-01&to=2026-12-31';
    const calls = mockApi(() => json(report()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    expect(screen.getByText('Khoảng ngày tối đa là 92 ngày.')).toBeTruthy();
    expect(reportCalls(calls)).toHaveLength(0);
  });

  it('shows the empty state and keeps the filters', async () => {
    mocks.search = 'from=2026-11-01&to=2026-11-07';
    mockApi(() => json(report()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText('Không có dữ liệu trong khoảng ngày này.');
    expect((screen.getByLabelText('Từ ngày') as HTMLInputElement).value).toBe('2026-11-01');
  });

  it('lists only the sources that have appointments', async () => {
    mockApi(() => json({ ...full(), bySource: sources({ walk_in: 4, staff: 6 }) }));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText('Lịch theo nguồn');
    expect(screen.getByText('Tại quầy')).toBeTruthy();
    expect(screen.getByText('Nhân viên tạo')).toBeTruthy();
    expect(screen.queryByText('Trang đặt lịch')).toBeNull();
    expect(screen.queryByText('App khách')).toBeNull();
  });

  it('hides the source card when every source is 0', async () => {
    mockApi(() => json(full()));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText('Giờ làm thực tế');
    expect(screen.queryByText('Lịch theo nguồn')).toBeNull();
  });

  it('shows the numbers, nothing else', async () => {
    mockApi(({ path }) =>
      path === '/reports/appointments' ? json(full()) : problem(404, 'NOT_FOUND'),
    );
    const { container } = renderScreen(
      <ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />,
    );
    await screen.findByText('Giờ làm thực tế');
    // The revenue block shows its heading while loading; wait for the 404 to remove it.
    await waitFor(() => expect(screen.queryByText('Doanh thu')).toBeNull());
    expect(screen.getByText('86')).toBeTruthy();
    expect(screen.getByText('3,2%')).toBeTruthy();
    expect(screen.getByText('Hoàn thành')).toBeTruthy();
    expect(screen.getByText('Chờ duyệt')).toBeTruthy();
    expect(screen.queryByText('Đã hủy')).toBeNull();
    expect(screen.getAllByText('Chưa có tên').length).toBeGreaterThan(0);
    expect(container.textContent?.toLowerCase()).not.toContain('doanh thu');
    expect(screen.queryByText('Theo cơ sở')).toBeNull();
  });

  it('shows a dash for a null no-show rate', async () => {
    mockApi(() =>
      json({
        ...full(),
        totals: { ...full().totals, noShowRate: null },
      }),
    );
    const { container } = renderScreen(
      <ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />,
    );
    await screen.findByText('Tỉ lệ vắng');
    expect(screen.getByText('—')).toBeTruthy();
    expect(container.textContent).not.toContain('NaN');
  });

  it('shows the branch table from two branches', async () => {
    const row = (id: string, name: string) => ({ branchId: id, branchName: name, ...metrics() });
    mockApi(() => json({ ...full(), byBranch: [row(B1, 'Cơ sở Q1'), row(B2, 'Cơ sở Q3')] }));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    expect(await screen.findByText('Theo cơ sở')).toBeTruthy();
  });

  it('offers a retry after a server error and keeps the filters', async () => {
    mocks.search = 'from=2026-11-01&to=2026-11-07';
    let n = 0;
    const calls = mockApi(({ path }) => {
      if (path !== '/reports/appointments') return problem(404, 'NOT_FOUND');
      return n++ === 0 ? problem(500, 'INTERNAL') : json(full());
    });
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText(/Không tải được dữ liệu\./);
    expect((screen.getByLabelText('Từ ngày') as HTMLInputElement).value).toBe('2026-11-01');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Giờ làm thực tế');
    expect(reportCalls(calls)).toHaveLength(2);
  });

  it('shows the forbidden page when the API answers 403', async () => {
    mockApi(() => problem(403, 'FORBIDDEN'));
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await waitFor(() => expect(screen.getByText('Bạn chưa có quyền truy cập')).toBeTruthy());
  });
});

const campaignTotals = () => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  campaigns: 4,
  sent: 300,
  unknown: 0,
  replied: 30,
  repliedRate: 0.1,
  bookings: 3,
  bookingsCompleted: 2,
});

const mockReports = (appointments = () => json(full()), campaigns = () => json(campaignTotals())) =>
  mockApi(({ path }) => {
    if (path === '/reports/appointments') return appointments();
    if (path === '/reports/campaigns') return campaigns();
    return problem(404, 'NOT_FOUND');
  });

const campaignUser = (permission: 'campaign.create' | 'campaign.approve' = 'campaign.create') =>
  meOf({
    'report.view': scope({ all: true }),
    [permission]: scope({ branchIds: [B1] }),
  });

describe('campaign bookings on ReportPage', () => {
  it.each(['campaign.create', 'campaign.approve'] as const)(
    'shows the totals for %s with one unfiltered GET',
    async (permission) => {
      const calls = mockReports();
      renderScreen(<ReportPage me={campaignUser(permission)} />);
      await screen.findByText('3 phát sinh · 2 đã hoàn thành');
      expect(screen.getAllByRole('heading', { name: 'Lịch từ campaign', level: 2 })).toHaveLength(
        1,
      );
      expect(screen.getByText('01/11/2026 – 07/11/2026 · Giờ Việt Nam')).toBeTruthy();
      expect(campaignCalls(calls)).toHaveLength(1);
      expect(campaignCalls(calls)[0]).toMatchObject({ method: 'GET', search: '' });
      expect(screen.queryByText('300')).toBeNull();
      expect(screen.queryByText('30')).toBeNull();
      expect(screen.queryByText('10%')).toBeNull();
    },
  );

  it('sends a complete valid URL range and the branch, without the performer', async () => {
    mocks.search = `from=2026-11-01&to=2026-11-07&branch=${B1}&performer=${uid(9)}`;
    const calls = mockReports();
    renderScreen(<ReportPage me={campaignUser()} />);
    await screen.findByText('3 phát sinh · 2 đã hoàn thành');
    expect(campaignCalls(calls)).toHaveLength(1);
    expect(Object.fromEntries(new URLSearchParams(campaignCalls(calls)[0]?.search))).toEqual({
      from: '2026-11-01',
      to: '2026-11-07',
      branchIds: B1,
    });
  });

  it('makes no campaign request for report.view alone', async () => {
    const calls = mockReports();
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />);
    await screen.findByText('Giờ làm thực tế');
    expect(campaignCalls(calls)).toHaveLength(0);
    expect(screen.queryByText('Lịch từ campaign')).toBeNull();
  });

  it.each(['from=2026-11-01', 'to=2026-11-07', 'from=2026-11-09&to=2026-11-01'])(
    'hides the card for the partial or invalid range %s',
    async (search) => {
      mocks.search = search;
      mockReports();
      renderScreen(<ReportPage me={campaignUser()} />);
      await screen.findByText('Giờ làm thực tế').catch(() => undefined);
      expect(screen.queryByText('3 phát sinh · 2 đã hoàn thành')).toBeNull();
    },
  );

  it.each([403, 404, 500])('silently omits campaign totals after HTTP %s', async (status) => {
    const calls = mockReports(undefined, () => problem(status, 'ERROR'));
    const client = new QueryClient({
      defaultOptions: { queries: { retry: 2, retryDelay: 0 } },
    });
    renderScreen(<ReportPage me={campaignUser()} />, client);
    await screen.findByText('Giờ làm thực tế');
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(campaignCalls(calls)).toHaveLength(1);
    expect(screen.queryByText('Lịch từ campaign')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('86')).toBeTruthy();
  });

  it('shows campaign totals alongside an empty appointment report', async () => {
    mockReports(() => json(report()));
    renderScreen(<ReportPage me={campaignUser()} />);
    await screen.findByText('Không có dữ liệu trong khoảng ngày này.');
    expect(await screen.findByText('3 phát sinh · 2 đã hoàn thành')).toBeTruthy();
  });

  it('shows campaign totals alongside a failed appointment report', async () => {
    mockReports(() => problem(500, 'INTERNAL'));
    renderScreen(<ReportPage me={campaignUser()} />);
    await screen.findByText(/Không tải được dữ liệu\./);
    expect(await screen.findByText('3 phát sinh · 2 đã hoàn thành')).toBeTruthy();
  });

  it('removes cached campaign totals when a refetch fails', async () => {
    let failed = false;
    const calls = mockReports(undefined, () =>
      failed ? problem(403, 'FORBIDDEN') : json(campaignTotals()),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<ReportPage me={campaignUser()} />, client);
    await screen.findByText('3 phát sinh · 2 đã hoàn thành');
    failed = true;
    await client.invalidateQueries({ queryKey: ['reports', 'campaigns'] });
    await waitFor(() => expect(screen.queryByText('Lịch từ campaign')).toBeNull());
    expect(campaignCalls(calls)).toHaveLength(2);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Giờ làm thực tế')).toBeTruthy();
  });

  it.each([
    ['missing numbers', { from: '2026-11-01', to: '2026-11-07' }],
    ['missing completions', { ...campaignTotals(), bookingsCompleted: undefined }],
    ['a string count', { ...campaignTotals(), bookings: '3' }],
    ['a string completion count', { ...campaignTotals(), bookingsCompleted: '2' }],
    ['missing dates', { bookings: 3, bookingsCompleted: 2 }],
    ['null', null],
  ])('ignores a malformed body with %s', async (_label, body) => {
    mockReports(undefined, () => json(body));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<ReportPage me={campaignUser()} />, client);
    await screen.findByText('Giờ làm thực tế');
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByText('Lịch từ campaign')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});
