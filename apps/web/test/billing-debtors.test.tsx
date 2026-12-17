// @vitest-environment jsdom
// S20-01d; US-CUS-19; invariants 2, 7: the "Đang nợ" view of the customer list against a scripted
// API.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerList } from '../components/customers/customer-list';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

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

const ALL = { all: true, branchIds: [] as string[], assigned: false, own: false };
const OWN = { all: false, branchIds: [] as string[], assigned: false, own: true };
const ONE_BRANCH = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof ALL>) =>
  ({ ...ownerMe, permissions }) as unknown as Me;
const reader = meWith({ 'customer.view': ALL, 'report.view': ALL });

const debtor = (n: number, name: string | null, debtVnd: number) => ({
  customerId: uid(n),
  name,
  debtVnd,
});
const report = (items: unknown[], nextCursor: string | null = null, count = items.length) =>
  json({ items, nextCursor, count, totalDebtVnd: count === 0 ? 0 : 9_000_000 });

function setup(
  me: Me,
  debt: (call: Call) => Response = () => report([debtor(61, 'Lan', 500_000)]),
) {
  const calls = mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/customers') return json({ items: [], nextCursor: null });
    if (c.path === '/customer-tags') return json({ items: [] });
    if (c.path === '/reports/customer-debt') return debt(c);
    return undefined;
  });
  renderScreen(<CustomerList me={me} />);
  return calls;
}

const debtCalls = (calls: Call[]) => calls.filter((c) => c.path === '/reports/customer-debt');
const openDebtors = () => userEvent.click(screen.getByRole('button', { name: 'Đang nợ' }));

describe('debtors view of the customer list', () => {
  it.each([
    ['no report.view', meWith({ 'customer.view': ALL })],
    ['report.view own only', meWith({ 'customer.view': ALL, 'report.view': OWN })],
    ['no customer.view', meWith({ 'report.view': ALL })],
  ])('is not offered with %s', async (_label, me) => {
    const calls = setup(me);
    await waitFor(() => expect(calls.some((c) => c.path === '/customers')).toBe(true));
    expect(screen.queryByRole('button', { name: 'Đang nợ' })).toBeNull();
    expect(debtCalls(calls)).toHaveLength(0);
  });

  it('shows the rows without a branch select for a one-branch report scope', async () => {
    setup(meWith({ 'customer.view': ALL, 'report.view': ONE_BRANCH }));
    await openDebtors();
    expect(await screen.findByText('Lan')).toBeTruthy();
    expect(screen.queryByRole('combobox', { name: 'Cơ sở' })).toBeNull();
  });

  it('asks for the picked branch', async () => {
    const calls = setup(reader);
    await openDebtors();
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Cơ sở' }), uid(3));
    await waitFor(() => expect(debtCalls(calls).at(-1)?.search).toContain(`branchIds=${uid(3)}`));
  });

  it('appends the next page and keeps the footer of the first', async () => {
    const calls = setup(reader, (c) =>
      c.search.includes('cursor=')
        ? report([debtor(62, 'Mai', 100_000)], null, 99)
        : report([debtor(61, 'Lan', 500_000)], 'next', 2),
    );
    await openDebtors();
    await userEvent.click(await screen.findByRole('button', { name: 'Xem thêm' }));
    expect(await screen.findByText('Mai')).toBeTruthy();
    expect(screen.getByText('Lan')).toBeTruthy();
    expect(debtCalls(calls)[1]?.search).toContain('cursor=next');
    expect(screen.getByText('2 khách đang nợ · Tổng nợ 9.000.000đ')).toBeTruthy();
  });

  it('keeps same-named customers apart and names the unnamed', async () => {
    setup(reader, () =>
      report([debtor(61, 'Lan', 500_000), debtor(62, 'Lan', 400_000), debtor(63, null, 300_000)]),
    );
    await openDebtors();
    const table = await screen.findByRole('table', { name: 'Khách đang nợ' });
    expect(within(table).getAllByText('Lan')).toHaveLength(2);
    expect(within(table).getByText('Khách chưa có tên')).toBeTruthy();
    const hrefs = within(table)
      .getAllByRole('link', { name: 'Xem đơn & thu' })
      .map((link) => link.getAttribute('href'));
    expect(hrefs).toEqual([61, 62, 63].map((n) => `/khach-hang/${uid(n)}?tab=billing`));
  });

  it('shows an empty state when nobody owes', async () => {
    setup(reader, () => report([]));
    await openDebtors();
    expect(await screen.findByText('Không có khách đang nợ')).toBeTruthy();
  });

  it('shows a notice and no amount on 403', async () => {
    setup(reader, () => problem(403, 'FORBIDDEN'));
    await openDebtors();
    expect(await screen.findByText('Không tải được danh sách đang nợ.')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\dđ/);
  });

  it('returns to the customer table', async () => {
    setup(reader);
    await openDebtors();
    await screen.findByText('Lan');
    await userEvent.click(screen.getByRole('button', { name: 'Tất cả khách' }));
    expect(screen.getByRole('search')).toBeTruthy();
    expect(screen.queryByText('Lan')).toBeNull();
  });
});
