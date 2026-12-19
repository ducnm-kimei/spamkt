// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { STATUS_ORDER } from '../lib/reports/model';
import { ReportPage } from '../components/reports/report-page';
import type { Me } from '../lib/auth/use-me';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const mocks = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

const B1 = uid(2);
const B2 = uid(3);
const scope = (
  s: Partial<{ all: boolean; branchIds: string[]; assigned: boolean; own: boolean }>,
) => ({
  all: false,
  branchIds: [] as string[],
  assigned: false,
  own: false,
  ...s,
});
const ALL = scope({ all: true });
const meOf = (permissions: Record<string, unknown>) =>
  ({
    user: { id: uid(1) },
    branches: [
      { id: B1, name: 'Cơ sở Q1' },
      { id: B2, name: 'Cơ sở Q3' },
    ],
    permissions,
  }) as unknown as Me;
const full = () => meOf({ 'report.view': ALL, 'customer.view': ALL });

const revenue = (patch: Record<string, unknown> = {}) => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  totalVnd: 12_500_000,
  byBranch: [
    { branchId: B1, branchName: 'Chi nhánh thu A', netVnd: 8_000_000 },
    { branchId: B2, branchName: 'Chi nhánh thu B', netVnd: 4_500_000 },
  ],
  byStaff: [
    { userId: uid(11), name: 'Thu ngân Lan', netVnd: 7_000_000 },
    { userId: uid(12), name: 'Thu ngân Minh', netVnd: 5_500_000 },
  ],
  byKind: [
    { kind: 'service', netVnd: 7_000_000 },
    { kind: 'package', netVnd: 3_000_000 },
    { kind: 'product', netVnd: 2_500_000 },
  ],
  unallocatedVnd: 0,
  bestSellers: [],
  ...patch,
});
const debt = (patch: Record<string, unknown> = {}) => ({
  items: [],
  nextCursor: null,
  count: 2,
  totalDebtVnd: 4_200_000,
  ...patch,
});

type Reply = () => Response;
const mockAll = (
  r: Reply = () => json(revenue()),
  d: Reply = () => json(debt()),
  a: Reply = () => problem(404, 'NOT_FOUND'),
) =>
  mockApi(({ path }) => {
    if (path === '/reports/revenue') return r();
    if (path === '/reports/customer-debt') return d();
    if (path === '/reports/appointments') return a();
    return problem(404, 'NOT_FOUND');
  });

type Calls = ReturnType<typeof mockApi>;
const callsTo = (calls: Calls, path: string) => calls.filter((c) => c.path === path);
const query = (calls: Calls, path: string) =>
  Object.fromEntries(new URLSearchParams(callsTo(calls, path)[0]?.search));
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const settle = async (client: QueryClient) => {
  await waitFor(() => expect(client.isFetching()).toBe(0));
};

// The block swaps its whole <section> when it goes from loading to error, so re-read it each time.
const findRetry = (title: string) =>
  waitFor(() => {
    const section = screen.getByRole('heading', { name: title }).closest('section') as HTMLElement;
    return within(section).getByRole('button', { name: 'Thử lại' });
  });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.search = '';
});

describe('billing blocks on ReportPage', () => {
  it('shows revenue and debt for report.view all with customer.view', async () => {
    mockAll();
    const { container } = renderScreen(<ReportPage me={full()} />);
    await screen.findByText('12.500.000đ');
    expect(screen.getByRole('heading', { name: 'Doanh thu', level: 2 })).toBeTruthy();
    expect(screen.getByText('01/11/2026 – 07/11/2026 · Giờ Việt Nam')).toBeTruthy();
    const branchTable = screen.getByRole('table', { name: 'Theo cơ sở thu' });
    expect(within(branchTable).getByText('Chi nhánh thu A')).toBeTruthy();
    expect(within(branchTable).getByText('8.000.000đ')).toBeTruthy();
    const staffTable = screen.getByRole('table', { name: 'Theo nhân viên thu' });
    expect(within(staffTable).getByText('Thu ngân Lan')).toBeTruthy();
    expect(within(staffTable).getByText('Thu ngân Minh')).toBeTruthy();
    expect(await screen.findByText('4.200.000đ')).toBeTruthy();
    expect(screen.getByText('2 khách đang nợ')).toBeTruthy();
    expect(screen.getByText('Tính đến hiện tại, không theo khoảng ngày.')).toBeTruthy();
    expect(container.querySelector('section#doanh-thu')).toBeTruthy();
  });

  it.each([
    ['own only', { 'report.view': scope({ own: true }), 'customer.view': ALL }],
    ['assigned only', { 'report.view': scope({ assigned: true }), 'customer.view': ALL }],
  ])('shows no block and sends no request for report.view %s', async (_l, permissions) => {
    const calls = mockAll();
    const client = newClient();
    renderScreen(<ReportPage me={meOf(permissions)} />, client);
    await settle(client);
    expect(screen.queryByText('Doanh thu')).toBeNull();
    expect(screen.queryByText('Công nợ cuối kỳ')).toBeNull();
    expect(callsTo(calls, '/reports/revenue')).toHaveLength(0);
    expect(callsTo(calls, '/reports/customer-debt')).toHaveLength(0);
  });

  it('sends no billing request without report.view', () => {
    const calls = mockAll();
    renderScreen(<ReportPage me={meOf({ 'customer.view': ALL })} />);
    expect(calls).toHaveLength(0);
  });

  it('shows revenue only without customer.view', async () => {
    const calls = mockAll();
    renderScreen(<ReportPage me={meOf({ 'report.view': ALL })} />);
    await screen.findByText('12.500.000đ');
    expect(screen.queryByText('Công nợ cuối kỳ')).toBeNull();
    expect(callsTo(calls, '/reports/customer-debt')).toHaveLength(0);
  });

  const branchUser = () =>
    meOf({ 'report.view': scope({ branchIds: [B1] }), 'customer.view': ALL });

  it('hides both blocks for a branch outside the report scope', async () => {
    mocks.search = `branch=${B2}`;
    const calls = mockAll();
    const client = newClient();
    renderScreen(<ReportPage me={branchUser()} />, client);
    await settle(client);
    expect(screen.queryByText('Doanh thu')).toBeNull();
    expect(callsTo(calls, '/reports/revenue')).toHaveLength(0);
    expect(callsTo(calls, '/reports/customer-debt')).toHaveLength(0);
  });

  it('sends the branch inside the report scope', async () => {
    mocks.search = `branch=${B1}`;
    const calls = mockAll();
    renderScreen(<ReportPage me={branchUser()} />);
    await screen.findByText('4.200.000đ');
    await screen.findByText('12.500.000đ');
    expect(query(calls, '/reports/revenue').branchIds).toBe(B1);
    expect(query(calls, '/reports/customer-debt').branchIds).toBe(B1);
  });

  it('sends the URL filters, never the performer', async () => {
    mocks.search = `from=2026-11-01&to=2026-11-07&branch=${B1}&performer=${uid(9)}`;
    const calls = mockAll();
    renderScreen(<ReportPage me={full()} />);
    await screen.findByText('4.200.000đ');
    await screen.findByText('12.500.000đ');
    expect(query(calls, '/reports/revenue')).toEqual({
      from: '2026-11-01',
      to: '2026-11-07',
      branchIds: B1,
    });
    expect(query(calls, '/reports/customer-debt')).toEqual({ limit: '1', branchIds: B1 });
    expect(screen.getByText('Bộ lọc “Người làm” không áp dụng cho doanh thu.')).toBeTruthy();
  });

  it('shows nothing and sends nothing when from is after to', async () => {
    mocks.search = 'from=2026-11-09&to=2026-11-01';
    const calls = mockAll();
    renderScreen(<ReportPage me={full()} />);
    expect(screen.queryByText('Doanh thu')).toBeNull();
    expect(screen.queryByText('Công nợ cuối kỳ')).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it.each([403, 404])('omits the blocks silently after HTTP %s', async (status) => {
    const fail = () => problem(status, 'ERROR');
    const calls = mockAll(fail, fail, () => problem(500, 'INTERNAL'));
    const client = newClient();
    renderScreen(<ReportPage me={full()} />, client);
    await waitFor(() => expect(callsTo(calls, '/reports/customer-debt')).toHaveLength(1));
    await settle(client);
    await waitFor(() => expect(screen.queryByText('Doanh thu')).toBeNull());
    expect(screen.queryByText('Công nợ cuối kỳ')).toBeNull();
    // Only the appointment report's own error remains.
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it.each([
    ['a server error', () => problem(500, 'INTERNAL')],
    ['a malformed body', () => json({ ...revenue(), totalVnd: '1' })],
  ])('offers a retry for revenue after %s', async (_l, bad) => {
    let n = 0;
    const calls = mockAll(() => (n++ === 0 ? bad() : json(revenue())));
    renderScreen(<ReportPage me={meOf({ 'report.view': ALL })} />);
    fireEvent.click(await findRetry('Doanh thu'));
    await screen.findByText('12.500.000đ');
    expect(callsTo(calls, '/reports/revenue')).toHaveLength(2);
  });

  it('offers a retry for the debt block after a server error', async () => {
    let n = 0;
    const calls = mockAll(undefined, () => (n++ === 0 ? problem(500, 'INTERNAL') : json(debt())));
    renderScreen(<ReportPage me={full()} />);
    fireEvent.click(await findRetry('Công nợ cuối kỳ'));
    await screen.findByText('4.200.000đ');
    expect(callsTo(calls, '/reports/customer-debt')).toHaveLength(2);
  });

  it.each([
    ['fails', () => problem(500, 'INTERNAL')],
    [
      'is empty',
      () =>
        json({
          from: '2026-11-01',
          to: '2026-11-07',
          timeZone: 'Asia/Ho_Chi_Minh',
          totals: {
            byStatus: Object.fromEntries(STATUS_ORDER.map((s) => [s, 0])),
            customerCount: 0,
            workedMinutes: 0,
            scheduledMinutes: 0,
            noShowRate: null,
            unassignedCount: 0,
          },
          byBranch: [],
          byPerformer: [],
        }),
    ],
  ])('still shows the blocks when the appointment report %s', async (_l, appointments) => {
    mockAll(undefined, undefined, appointments);
    renderScreen(<ReportPage me={full()} />);
    expect(await screen.findByText('12.500.000đ')).toBeTruthy();
    expect(await screen.findByText('4.200.000đ')).toBeTruthy();
  });

  it('shows zero and the empty text', async () => {
    mockAll(() =>
      json(
        revenue({
          totalVnd: 0,
          byBranch: [],
          byStaff: [],
          byKind: [
            { kind: 'service', netVnd: 0 },
            { kind: 'package', netVnd: 0 },
            { kind: 'product', netVnd: 0 },
          ],
        }),
      ),
    );
    renderScreen(<ReportPage me={meOf({ 'report.view': ALL })} />);
    expect(await screen.findByText('0đ')).toBeTruthy();
    expect(screen.getByText('Chưa có khoản thu trong khoảng ngày này.')).toBeTruthy();
    expect(screen.queryByRole('table', { name: 'Theo cơ sở thu' })).toBeNull();
  });

  it('shows negative amounts', async () => {
    mockAll(() =>
      json(
        revenue({
          totalVnd: -500_000,
          byStaff: [{ userId: uid(11), name: 'Thu ngân Lan', netVnd: -500_000 }],
        }),
      ),
    );
    renderScreen(<ReportPage me={meOf({ 'report.view': ALL })} />);
    await screen.findByRole('table', { name: 'Theo nhân viên thu' });
    expect(screen.getAllByText('-500.000đ')).toHaveLength(2);
  });

  it('never renders debtor names', async () => {
    mockAll(undefined, () =>
      json(debt({ items: [{ customerId: uid(20), name: 'KHACH-BI-MAT', debtVnd: 1000 }] })),
    );
    const { container } = renderScreen(<ReportPage me={full()} />);
    await screen.findByText('4.200.000đ');
    expect(container.textContent).not.toContain('KHACH-BI-MAT');
  });

  it('filters only the staff rows with a customer.payment grant', async () => {
    mockAll();
    renderScreen(<ReportPage me={meOf({ 'report.view': ALL, 'customer.payment': ALL })} />);
    const select = await screen.findByLabelText('Nhân viên thu');
    expect(Array.from(select.querySelectorAll('option')).map((o) => o.textContent)).toEqual([
      'Tất cả nhân viên thu',
      'Thu ngân Lan',
      'Thu ngân Minh',
    ]);
    fireEvent.change(select, { target: { value: uid(12) } });
    const staffTable = screen.getByRole('table', { name: 'Theo nhân viên thu' });
    expect(within(staffTable).queryByText('Thu ngân Lan')).toBeNull();
    expect(within(staffTable).getByText('Thu ngân Minh')).toBeTruthy();
    expect(screen.getByText('12.500.000đ')).toBeTruthy();
    expect(screen.getByText('Chi nhánh thu A')).toBeTruthy();
    expect(screen.getByText('Chi nhánh thu B')).toBeTruthy();
  });

  it.each([
    ['absent', {}],
    ['assigned', { 'customer.payment': scope({ assigned: true }) }],
  ])('shows no staff select when customer.payment is %s', async (_l, extra) => {
    mockAll();
    renderScreen(<ReportPage me={meOf({ 'report.view': ALL, ...extra })} />);
    await screen.findByRole('table', { name: 'Theo nhân viên thu' });
    expect(screen.queryByLabelText('Nhân viên thu')).toBeNull();
  });

  it('removes the blocks when report.view is narrowed to own', async () => {
    mockAll();
    function Revocable() {
      const [me, setMe] = useState(full());
      const narrow = () =>
        setMe(meOf({ 'report.view': scope({ own: true }), 'customer.view': ALL }));
      return (
        <>
          <button type="button" onClick={narrow}>
            narrow
          </button>
          <ReportPage me={me} />
        </>
      );
    }
    renderScreen(<Revocable />);
    await screen.findByText('12.500.000đ');
    await screen.findByText('4.200.000đ');
    fireEvent.click(screen.getByRole('button', { name: 'narrow' }));
    expect(screen.queryByText('12.500.000đ')).toBeNull();
    expect(screen.queryByText('4.200.000đ')).toBeNull();
  });
});
