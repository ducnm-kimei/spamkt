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

const PATH = '/reports/returns-conversions';
const B1 = uid(2);
const B2 = uid(3);
const scope = (s: Partial<{ all: boolean; assigned: boolean; own: boolean }>) => ({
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

const amounts = (patch: Record<string, number> = {}) => ({
  restockedQuantity: 3,
  discardedQuantity: 1,
  serviceQuantity: 2,
  returnValueVnd: 900_000,
  convertedSessions: 5,
  conversionValueVnd: 1_500_000,
  reversedSessions: 4,
  reversedValueVnd: 250_000,
  ...patch,
});
const report = (patch: Record<string, unknown> = {}) => ({
  from: '2026-11-01',
  to: '2026-11-07',
  timeZone: 'Asia/Ho_Chi_Minh',
  ...amounts(),
  byBranch: [
    {
      branchId: B1,
      branchName: 'Chi nhánh đổi A',
      ...amounts({ returnValueVnd: 600_000, conversionValueVnd: 1_000_000 }),
    },
    {
      branchId: B2,
      branchName: 'Chi nhánh đổi B',
      ...amounts({ returnValueVnd: 300_000, conversionValueVnd: 500_000 }),
    },
  ],
  ...patch,
});

type Reply = () => Response;
// Every other report answers 404, so its block stays hidden.
const mockReturns = (reply: Reply = () => json(report())) =>
  mockApi(({ path }) => (path === PATH ? reply() : problem(404, 'NOT_FOUND')));

type Calls = ReturnType<typeof mockApi>;
const returnsCalls = (calls: Calls) => calls.filter((c) => c.path === PATH);
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });
const settle = async (client: QueryClient) => {
  await waitFor(() => expect(client.isFetching()).toBe(0));
};
const heading = () => screen.queryByRole('heading', { name: 'Đổi trả/quy đổi', level: 2 });
const block = () => heading()?.closest('section') as HTMLElement;
const findContent = () => screen.findByRole('heading', { name: 'Quy đổi buổi', level: 3 });
const pairs = () =>
  Array.from(block().querySelectorAll('dt')).map((dt) => [
    dt.textContent,
    dt.nextElementSibling?.textContent,
  ]);
const NOTE = 'Số dư đổi ra không phải doanh thu và không hoàn tiền mặt.';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  mocks.search = '';
});

describe('returns and conversions block on ReportPage', () => {
  it('shows both groups, the branch table and the note', async () => {
    mockReturns();
    renderScreen(<ReportPage me={full()} />);
    await findContent();
    const section = block();
    expect(within(section).getByText('Từ 01/11/2026 đến 07/11/2026')).toBeTruthy();
    expect(within(section).getByRole('heading', { name: 'Đổi trả', level: 3 })).toBeTruthy();
    expect(pairs()).toEqual([
      ['Nhập lại kho', '3'],
      ['Hủy hàng', '1'],
      ['Dịch vụ đã trả', '2'],
      ['Giá trị đổi', '900.000đ'],
      ['Buổi đã quy đổi', '5'],
      ['Giá trị quy đổi', '1.500.000đ'],
      ['Buổi đã hoàn', '4'],
      ['Giá trị hoàn', '250.000đ'],
    ]);
    expect(
      within(section).getByRole('heading', { name: 'Đổi trả/quy đổi theo cơ sở', level: 3 }),
    ).toBeTruthy();
    const table = within(section).getByRole('table', { name: 'Đổi trả/quy đổi theo cơ sở' });
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(['Cơ sở', 'Giá trị đổi', 'Giá trị quy đổi', 'Giá trị hoàn']);
    const rows = within(table).getAllByRole('row').slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('Chi nhánh đổi A');
    expect(
      within(rows[1]!)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    ).toEqual(['300.000đ', '500.000đ', '250.000đ']);
    expect(within(section).getByText(NOTE)).toBeTruthy();
  });

  it.each([
    [
      'adds the reversed column when one branch has a reversal',
      [0, 250_000],
      ['Cơ sở', 'Giá trị đổi', 'Giá trị quy đổi', 'Giá trị hoàn'],
      [
        ['600.000đ', '1.000.000đ', '0đ'],
        ['300.000đ', '500.000đ', '250.000đ'],
      ],
    ],
    [
      'keeps two value columns when no branch has a reversal',
      [0, 0],
      ['Cơ sở', 'Giá trị đổi', 'Giá trị quy đổi'],
      [
        ['600.000đ', '1.000.000đ'],
        ['300.000đ', '500.000đ'],
      ],
    ],
  ])('%s', async (_l, reversed, headers, cells) => {
    const byBranch = report().byBranch.map((row, i) => ({
      ...row,
      reversedValueVnd: reversed[i],
    }));
    mockReturns(() => json(report({ byBranch })));
    renderScreen(<ReportPage me={full()} />);
    await findContent();
    const table = within(block()).getByRole('table');
    expect(
      within(table)
        .getAllByRole('columnheader')
        .map((cell) => cell.textContent),
    ).toEqual(headers);
    expect(
      within(table)
        .getAllByRole('row')
        .slice(1)
        .map((row) =>
          within(row)
            .getAllByRole('cell')
            .map((cell) => cell.textContent),
        ),
    ).toEqual(cells);
  });

  it('hides the branch table for a single branch', async () => {
    mockReturns(() => json(report({ byBranch: report().byBranch.slice(0, 1) })));
    renderScreen(<ReportPage me={full()} />);
    await findContent();
    expect(within(block()).queryByRole('table')).toBeNull();
  });

  it('hides the reversed lines when they are zero', async () => {
    const byBranch = report().byBranch.map((row) => ({
      ...row,
      reversedSessions: 0,
      reversedValueVnd: 0,
    }));
    mockReturns(() => json(report({ reversedSessions: 0, reversedValueVnd: 0, byBranch })));
    renderScreen(<ReportPage me={full()} />);
    await findContent();
    expect(within(block()).getByRole('table')).toBeTruthy();
    expect(within(block()).queryByText('Buổi đã hoàn')).toBeNull();
    expect(within(block()).queryByText('Giá trị hoàn')).toBeNull();
  });

  it('shows only the empty text without branch rows', async () => {
    mockReturns(() => json(report({ byBranch: [] })));
    renderScreen(<ReportPage me={full()} />);
    await screen.findByText('Chưa có đổi trả hay quy đổi trong kỳ.');
    expect(block().querySelector('dl')).toBeNull();
    expect(within(block()).queryByRole('table')).toBeNull();
  });

  it.each([
    ['own only', scope({ own: true })],
    ['assigned only', scope({ assigned: true })],
  ])('shows no block and sends no request for report.view %s', async (_l, grant) => {
    const calls = mockReturns();
    const client = newClient();
    renderScreen(<ReportPage me={meOf({ 'report.view': grant })} />, client);
    await settle(client);
    expect(heading()).toBeNull();
    expect(returnsCalls(calls)).toHaveLength(0);
  });

  it.each([403, 404])('omits the block silently after HTTP %s', async (status) => {
    const calls = mockReturns(() => problem(status, 'ERROR'));
    const client = newClient();
    renderScreen(<ReportPage me={full()} />, client);
    await waitFor(() => expect(returnsCalls(calls)).toHaveLength(1));
    await settle(client);
    await waitFor(() => expect(heading()).toBeNull());
  });

  it('offers a retry after a server error', async () => {
    let n = 0;
    const calls = mockReturns(() => (n++ === 0 ? problem(500, 'INTERNAL') : json(report())));
    renderScreen(<ReportPage me={full()} />);
    // The block swaps its whole <section> from loading to error, so re-read it each time.
    const retry = await waitFor(() => within(block()).getByRole('button', { name: 'Thử lại' }));
    fireEvent.click(retry);
    await findContent();
    expect(returnsCalls(calls)).toHaveLength(2);
  });

  it('sends the URL filters, never the performer, and asks again for another branch', async () => {
    mocks.search = `from=2026-11-01&to=2026-11-07&branch=${B1}&performer=${uid(9)}`;
    const calls = mockReturns();
    const client = newClient();
    const view = renderScreen(<ReportPage me={full()} />, client);
    await findContent();
    expect(Object.fromEntries(new URLSearchParams(returnsCalls(calls)[0]?.search))).toEqual({
      from: '2026-11-01',
      to: '2026-11-07',
      branchIds: B1,
    });
    expect(screen.getByText('Bộ lọc “Người làm” không áp dụng cho đổi trả/quy đổi.')).toBeTruthy();
    view.unmount();
    mocks.search = `from=2026-11-01&to=2026-11-07&branch=${B2}`;
    renderScreen(<ReportPage me={full()} />, client);
    await waitFor(() => expect(returnsCalls(calls)).toHaveLength(2));
    expect(new URLSearchParams(returnsCalls(calls)[1]?.search).get('branchIds')).toBe(B2);
  });
});
