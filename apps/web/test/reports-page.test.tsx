// @vitest-environment jsdom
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
const report = (patch: Record<string, unknown> = {}) => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  totals: { ...metrics(), unassignedCount: 0 },
  byBranch: [],
  byPerformer: [],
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

  it('shows the numbers, nothing else', async () => {
    mockApi(() => json(full()));
    const { container } = renderScreen(
      <ReportPage me={meOf({ 'report.view': scope({ all: true }) })} />,
    );
    await screen.findByText('Giờ làm thực tế');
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
    const calls = mockApi(() => (n++ === 0 ? problem(500, 'INTERNAL') : json(full())));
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
