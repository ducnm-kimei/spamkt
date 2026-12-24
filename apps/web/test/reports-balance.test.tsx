// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReportPage } from '../components/reports/report-page';
import type { Me } from '../lib/auth/use-me';
import { json, mockApi, problem, renderScreen, uid } from './helpers/api-harness';

const mocks = vi.hoisted(() => ({ search: '' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));

const PATH = '/reports/customer-balance';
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
const meOf = (permissions: Record<string, unknown>) =>
  ({
    user: { id: uid(1) },
    branches: [
      { id: B1, name: 'Cơ sở Q1' },
      { id: B2, name: 'Cơ sở Q3' },
    ],
    permissions,
  }) as unknown as Me;
const full = () => meOf({ 'report.view': scope({ all: true }) });

const amounts = (
  openingVnd: number,
  issuedVnd: number,
  spentVnd: number,
  expiredVnd: number,
  voidedVnd: number,
) => ({
  openingVnd,
  issuedVnd,
  spentVnd,
  expiredVnd,
  voidedVnd,
  closingVnd: openingVnd + issuedVnd - spentVnd - expiredVnd - voidedVnd,
});
const balance = (patch: Record<string, unknown> = {}) => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  ...amounts(5_000_000, 4_000_000, 2_000_000, 600_000, 100_000),
  byBranch: [
    {
      branchId: B1,
      branchName: 'Chi nhánh dư A',
      ...amounts(3_000_000, 2_500_000, 1_500_000, 400_000, 70_000),
    },
    {
      branchId: B2,
      branchName: 'Chi nhánh dư B',
      ...amounts(2_000_000, 1_500_000, 500_000, 200_000, 30_000),
    },
  ],
  ...patch,
});

type Reply = () => Response;
// Revenue and debt answer 404, so their blocks stay hidden.
const mockBalance = (
  reply: Reply = () => json(balance()),
  appointments: Reply = () => problem(404, 'NOT_FOUND'),
) =>
  mockApi(({ path }) => {
    if (path === PATH) return reply();
    if (path === '/reports/appointments') return appointments();
    return problem(404, 'NOT_FOUND');
  });

type Calls = ReturnType<typeof mockApi>;
const balanceCalls = (calls: Calls) => calls.filter((c) => c.path === PATH);
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const settle = async (client: QueryClient) => {
  await waitFor(() => expect(client.isFetching()).toBe(0));
};
const heading = () => screen.queryByRole('heading', { name: 'Số dư cấp', level: 2 });
const block = () => heading()?.closest('section') as HTMLElement;
const findClosing = () => screen.findByText('Số dư cấp còn lại (nghĩa vụ phục vụ)');
const NOTE = /^Không tính vào doanh thu\./;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.search = '';
});

describe('grant balance block on ReportPage', () => {
  it('shows the six amounts, the branch table and the note', async () => {
    mockBalance();
    renderScreen(<ReportPage me={full()} />);
    await findClosing();
    const section = block();
    expect(within(section).getByText('01/11/2026 – 07/11/2026 · Giờ Việt Nam')).toBeTruthy();
    expect(within(section).getByText('6.300.000đ')).toBeTruthy();
    const list = section.querySelector('dl') as HTMLElement;
    const pairs = Array.from(list.querySelectorAll('dt')).map((dt) => [
      dt.textContent,
      dt.nextElementSibling?.textContent,
    ]);
    expect(pairs).toEqual([
      ['Đầu kỳ', '5.000.000đ'],
      ['Phát hành', '4.000.000đ'],
      ['Tiêu từ số dư cấp', '2.000.000đ'],
      ['Hết hạn', '600.000đ'],
      ['Đã hủy', '100.000đ'],
    ]);
    const table = within(section).getByRole('table', { name: 'Số dư cấp theo cơ sở' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Cơ sở', 'Phát hành', 'Tiêu từ số dư cấp', 'Hết hạn', 'Đã hủy', 'Còn lại']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Chi nhánh dư A');
    expect(
      within(rows[0]!)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['2.500.000đ', '1.500.000đ', '400.000đ', '70.000đ', '3.530.000đ']);
    expect(rows[1]?.textContent).toContain('Chi nhánh dư B');
    expect(within(section).getByText(NOTE)).toBeTruthy();
    expect(within(section).queryByText(/Người làm/)).toBeNull();
  });

  it('hides the branch table for a single branch', async () => {
    mockBalance(() => json(balance({ byBranch: balance().byBranch.slice(0, 1) })));
    renderScreen(<ReportPage me={full()} />);
    await findClosing();
    expect(within(block()).queryByRole('table')).toBeNull();
    expect(block().querySelector('dl')).toBeTruthy();
  });

  it('shows a negative spent amount with its sign', async () => {
    mockBalance(() => json(balance({ spentVnd: -250_000 })));
    renderScreen(<ReportPage me={full()} />);
    await findClosing();
    expect(within(block()).getByText('-250.000đ')).toBeTruthy();
  });

  it('shows only the empty text without branch rows', async () => {
    mockBalance(() => json(balance({ ...amounts(0, 0, 0, 0, 0), byBranch: [] })));
    renderScreen(<ReportPage me={full()} />);
    await screen.findByText('Chưa có số dư cấp trong khoảng ngày này.');
    expect(within(block()).queryByRole('table')).toBeNull();
    expect(block().querySelector('dl')).toBeNull();
    expect(within(block()).queryByText(NOTE)).toBeNull();
  });

  it.each([
    ['own only', scope({ own: true })],
    ['assigned only', scope({ assigned: true })],
  ])('shows no block and sends no request for report.view %s', async (_l, grant) => {
    const calls = mockBalance();
    const client = newClient();
    renderScreen(<ReportPage me={meOf({ 'report.view': grant })} />, client);
    await settle(client);
    expect(heading()).toBeNull();
    expect(balanceCalls(calls)).toHaveLength(0);
  });

  it('sends no request for a branch outside the report scope', async () => {
    mocks.search = `branch=${B2}`;
    const calls = mockBalance();
    const client = newClient();
    renderScreen(<ReportPage me={meOf({ 'report.view': scope({ branchIds: [B1] }) })} />, client);
    await settle(client);
    expect(heading()).toBeNull();
    expect(balanceCalls(calls)).toHaveLength(0);
  });

  it('sends the URL filters, never the performer', async () => {
    mocks.search = `from=2026-11-01&to=2026-11-07&branch=${B1}&performer=${uid(9)}`;
    const calls = mockBalance();
    renderScreen(<ReportPage me={full()} />);
    await findClosing();
    expect(Object.fromEntries(new URLSearchParams(balanceCalls(calls)[0]?.search))).toEqual({
      from: '2026-11-01',
      to: '2026-11-07',
      branchIds: B1,
    });
    expect(screen.getByText('Bộ lọc “Người làm” không áp dụng cho số dư cấp.')).toBeTruthy();
  });

  it.each([403, 404])('omits the block silently after HTTP %s', async (status) => {
    const calls = mockBalance(
      () => problem(status, 'ERROR'),
      () => problem(500, 'INTERNAL'),
    );
    const client = newClient();
    renderScreen(<ReportPage me={full()} />, client);
    await waitFor(() => expect(balanceCalls(calls)).toHaveLength(1));
    await settle(client);
    await waitFor(() => expect(heading()).toBeNull());
    // Only the appointment report's own error remains.
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('offers a retry after a server error', async () => {
    let n = 0;
    const calls = mockBalance(() => (n++ === 0 ? problem(500, 'INTERNAL') : json(balance())));
    renderScreen(<ReportPage me={full()} />);
    // The block swaps its whole <section> from loading to error, so re-read it each time.
    const retry = await waitFor(() => within(block()).getByRole('button', { name: 'Thử lại' }));
    fireEvent.click(retry);
    await findClosing();
    expect(within(block()).getByText('6.300.000đ')).toBeTruthy();
    expect(balanceCalls(calls)).toHaveLength(2);
  });

  it('sends no request when from is after to', () => {
    mocks.search = 'from=2026-11-09&to=2026-11-01';
    const calls = mockBalance();
    renderScreen(<ReportPage me={full()} />);
    expect(heading()).toBeNull();
    expect(balanceCalls(calls)).toHaveLength(0);
  });

  it('rejects a response with an extra field', async () => {
    mockBalance(() => json({ ...balance(), customerName: 'KHACH-BI-MAT' }));
    const { container } = renderScreen(<ReportPage me={full()} />);
    await waitFor(() => within(block()).getByRole('button', { name: 'Thử lại' }));
    expect(container.textContent).not.toContain('6.300.000đ');
  });
});
