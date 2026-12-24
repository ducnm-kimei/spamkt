// @vitest-environment jsdom
// S13-02a; invariants 2, 7: the read-only "Liệu trình" tab against a scripted API.
import { summarizeCustomerPackage } from '@spamkt/shared';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CustomerProfile } from '../components/customers/customer-profile';
import { PackagesTab } from '../components/packages/packages-tab';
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

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}));
vi.mock('next/link', () => ({
  default: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(70);
let seq = 0;
interface Spec {
  title?: string;
  status?: 'active' | 'completed' | 'cancelled' | 'expired';
  expiresOn?: string | null;
  lines: [string, number, number][];
  cancelReason?: string | null;
}
function pkg(spec: Spec) {
  seq += 1;
  const items = spec.lines.map(([serviceName, sessionsIncluded, used], i) => ({
    id: uid(100 + seq * 10 + i),
    serviceId: uid(200 + seq * 10 + i),
    serviceName,
    sessionsIncluded,
    used,
    remaining: sessionsIncluded - used,
  }));
  // The server stores 'completed' once every line is used up (ledger repository).
  const usedUp = items.every((item) => item.remaining === 0);
  const status = spec.status ?? (usedUp ? 'completed' : 'active');
  const expiresOn = spec.expiresOn ?? null;
  return {
    id: uid(300 + seq),
    title: spec.title ?? `Gói ${seq}`,
    branchId: null,
    branchName: null,
    expiresOn,
    referencePriceVnd: null,
    internalNote: null,
    status,
    cancelReason: spec.cancelReason ?? null,
    version: 1,
    createdBy: uid(1),
    createdByName: 'Lan',
    createdAt: '2026-12-01T03:00:00.000Z',
    items,
    kind: 'sessions' as const,
    validDays: null,
    ...summarizeCustomerPackage({
      kind: 'sessions',
      status,
      expiresOn,
      vnToday: '2026-12-17',
      items,
    }),
  };
}
const page = (items: unknown[], nextCursor: string | null = null) => json({ items, nextCursor });
const usage = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  itemId: uid(1),
  serviceName: 'Peel da',
  kind: 'auto',
  appointmentId: null,
  reversesUsageId: null,
  reversed: false,
  reason: null,
  sessions: null,
  balanceVnd: null,
  actorUserId: uid(1),
  actorName: 'Lan',
  createdAt: '2026-12-10T03:00:00.000Z',
  ...over,
});

interface Options {
  list?: (c: Call) => Response;
  usages?: (c: Call) => Response;
  /** Extra permissions on top of the owner's (the write actions). */
  permissions?: Record<string, unknown>;
}
function setup(options: Options = {}) {
  const calls = mockApi((c) => {
    if (c.path === '/me')
      return json({
        ...ownerMe,
        permissions: { ...ownerMe.permissions, ...options.permissions },
      });
    if (c.path === `/customers/${ID}/packages`) return options.list?.(c) ?? page([]);
    if (/\/packages\/[^/]+\/usages$/.test(c.path)) return options.usages?.(c) ?? page([]);
    return undefined;
  });
  renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />);
  return calls;
}
const text = () => document.body.textContent ?? '';
const all = () => userEvent.click(screen.getByRole('button', { name: 'Tất cả' }));

describe('packages tab: near empty is the server verdict', () => {
  it('remaining 1 shows "Sắp hết"', async () => {
    setup({ list: () => page([pkg({ lines: [['Peel da', 6, 5]] })]) });
    expect(await screen.findByText('Sắp hết')).toBeTruthy();
    expect(screen.getByText('Tổng còn 1/6 buổi')).toBeTruthy();
  });

  it('remaining 2 shows no badge', async () => {
    setup({ list: () => page([pkg({ lines: [['Peel da', 6, 4]] })]) });
    await screen.findByText('Tổng còn 2/6 buổi');
    expect(text()).not.toContain('Sắp hết');
  });

  it('a finished line next to a long one is not near empty', async () => {
    setup({
      list: () =>
        page([
          pkg({
            lines: [
              ['Chăm sóc da', 2, 2],
              ['Điều trị nám', 6, 4],
            ],
          }),
        ]),
    });
    await screen.findByText('Tổng còn 2/8 buổi');
    expect(text()).not.toContain('Sắp hết');
  });

  it('remaining 1 across two lines shows "Sắp hết"', async () => {
    setup({
      list: () =>
        page([
          pkg({
            lines: [
              ['Chăm sóc da', 2, 2],
              ['Điều trị nám', 3, 2],
            ],
          }),
        ]),
    });
    expect(await screen.findByText('Sắp hết')).toBeTruthy();
  });

  it('remaining 0 is completed, listed under "Đã xong", no badge', async () => {
    setup({ list: () => page([pkg({ lines: [['Peel da', 3, 3]] })]) });
    expect(await screen.findByText('Không có gói nào trong mục này.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Đã xong' }));
    expect(screen.getByText('Hoàn thành', { selector: 'span' })).toBeTruthy();
    expect(text()).not.toContain('Sắp hết');
  });

  it('an expired package is "Hết hạn" without a near-empty badge', async () => {
    setup({
      list: () => page([pkg({ expiresOn: '2026-12-01', lines: [['Peel da', 6, 5]] })]),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    expect(screen.getByText('Hết hạn')).toBeTruthy();
    expect(screen.getByText('Hạn 01/12/2026')).toBeTruthy();
    expect(text()).not.toContain('Sắp hết');
  });

  it('a cancelled package is "Đã hủy" with its reason and no badge', async () => {
    setup({
      list: () =>
        page([
          pkg({ status: 'cancelled', cancelReason: 'Khách đổi ý', lines: [['Peel da', 6, 5]] }),
        ]),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    expect(screen.getByText('Đã hủy', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Lý do hủy: Khách đổi ý')).toBeTruthy();
    expect(text()).not.toContain('Sắp hết');
  });
});

describe('packages tab: a package closed by the expiry job (S31-04)', () => {
  const closed = () => {
    const base = pkg({
      status: 'expired',
      expiresOn: '2026-12-01',
      lines: [['Peel da', 6, 2]],
    });
    return {
      ...base,
      remainingSessions: 0,
      items: base.items.map((item) => ({ ...item, remaining: 0 })),
    };
  };
  const writer = { 'customer.package': ownerMe.permissions['tenant.settings'] };

  it('offers no use, reversal or cancel', async () => {
    setup({ list: () => page([closed()]), permissions: writer });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    expect(screen.getByText('Tổng còn 0/6 buổi')).toBeTruthy();
    for (const name of ['Trừ 1 buổi', 'Hoàn 1 buổi', 'Hủy gói'])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sửa' })).toBeTruthy();
  });

  it('names the expiry row "Hết hạn" in the history', async () => {
    setup({
      list: () => page([closed()]),
      usages: () => page([usage(43, { kind: 'expiry', sessions: 4, actorName: null })]),
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    await userEvent.click(screen.getByRole('button', { name: /Lượt dùng/ }));
    // The package badge and the history row.
    await waitFor(() => expect(screen.getAllByText('Hết hạn')).toHaveLength(2));
  });
});

describe('packages tab: expiry countdown (S31-05a)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  // Only Date is faked, so queries and userEvent keep their real timers.
  const at = (instant: string) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(instant));
  };
  const expiring = (expiresOn: string, over: Partial<Spec> = {}) =>
    pkg({ expiresOn, lines: [['Peel da', 6, 1]], ...over });
  const show = async (item: unknown) => {
    setup({ list: () => page([item]) });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
  };

  it('counts one day left at 23:59 in Vietnam', async () => {
    at('2026-12-16T16:59:00Z');
    await show(expiring('2026-12-17'));
    expect(screen.getByText('Hạn 17/12/2026 · còn 1 ngày')).toBeTruthy();
    expect(screen.getByText('Sắp hết hạn')).toBeTruthy();
  });

  it('says today from 00:00 in Vietnam', async () => {
    at('2026-12-16T17:00:00Z');
    await show(expiring('2026-12-17'));
    expect(screen.getByText('Hạn 17/12/2026 · hết hạn hôm nay')).toBeTruthy();
    expect(screen.getByText('Sắp hết hạn')).toBeTruthy();
  });

  it('counts eight days without the badge', async () => {
    at('2026-12-16T03:00:00Z');
    await show(expiring('2026-12-24'));
    expect(screen.getByText('Hạn 24/12/2026 · còn 8 ngày')).toBeTruthy();
    expect(text()).not.toContain('Sắp hết hạn');
  });

  it.each(['completed', 'cancelled'] as const)(
    'shows only the date on a %s package',
    async (status) => {
      at('2026-12-16T03:00:00Z');
      await show(expiring('2026-12-18', { status }));
      expect(screen.getByText('Hạn 18/12/2026')).toBeTruthy();
      expect(text()).not.toContain('Sắp hết hạn');
    },
  );

  it('shows only the date when a live package is already past it', async () => {
    at('2026-12-20T03:00:00Z');
    await show(expiring('2026-12-18'));
    expect(screen.getByText('Hạn 18/12/2026')).toBeTruthy();
    expect(text()).not.toContain('Sắp hết hạn');
  });

  it('names a time package and its validity', async () => {
    const base = expiring('2027-01-31');
    await show({
      ...base,
      kind: 'time',
      validDays: 30,
      totalSessions: null,
      remainingSessions: null,
      items: base.items.map((item) => ({ ...item, sessionsIncluded: null, remaining: null })),
    });
    expect(screen.getByText('Gói theo thời gian · hiệu lực 30 ngày')).toBeTruthy();
  });

  it.each([
    [4, 'Hủy 4 buổi'],
    [0, null],
  ])('shows %i forfeited sessions on the expiry row', async (sessions, label) => {
    setup({
      list: () => page([expiring('2027-01-31')]),
      usages: () => page([usage(44, { kind: 'expiry', sessions, actorName: null })]),
    });
    await userEvent.click(await screen.findByRole('button', { name: /Lượt dùng/ }));
    await screen.findByText('Hết hạn');
    if (label) expect(screen.getByText(label)).toBeTruthy();
    else expect(text()).not.toContain('Hủy 0');
  });
});

describe('packages tab: list and filters', () => {
  it('reads every page before drawing any card', async () => {
    let release: (response: Response) => void = () => {};
    const second = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = mockApi((c) => {
      if (c.path === '/me') return json(ownerMe);
      if (c.path === `/customers/${ID}/packages`)
        return c.search.includes('cursor=p2')
          ? second
          : page([pkg({ title: 'Gói đầu', lines: [['Peel da', 6, 1]] })], 'p2');
      return undefined;
    });
    renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />);
    await waitFor(() => expect(calls.some((c) => c.search.includes('cursor=p2'))).toBe(true));
    expect(screen.getByRole('status')).toBeTruthy();
    expect(text()).not.toContain('Gói đầu');
    release(page([pkg({ title: 'Gói sau', lines: [['Peel da', 6, 1]] })]));
    expect(await screen.findByText('Gói sau')).toBeTruthy();
    expect(screen.getByText('Gói đầu')).toBeTruthy();
  });

  it('default hides finished packages; "Tất cả" shows them; no match says so', async () => {
    setup({
      list: () =>
        page([
          pkg({ title: 'Gói đang dùng', lines: [['Peel da', 6, 1]] }),
          pkg({ title: 'Gói xong', lines: [['Peel da', 3, 3]] }),
        ]),
    });
    expect(await screen.findByText('Gói đang dùng')).toBeTruthy();
    expect(screen.queryByText('Gói xong')).toBeNull();
    expect(screen.getByRole('button', { name: 'Đang dùng' }).getAttribute('aria-pressed')).toBe(
      'true',
    );
    await all();
    expect(screen.getByText('Gói xong')).toBeTruthy();
    expect(screen.getByText('Gói đang dùng')).toBeTruthy();
  });

  it('no match for the filter shows the filter message', async () => {
    setup({ list: () => page([pkg({ lines: [['Peel da', 3, 3]] })]) });
    expect(await screen.findByText('Không có gói nào trong mục này.')).toBeTruthy();
  });

  it('no packages at all shows the empty state', async () => {
    setup();
    expect(await screen.findByText('Chưa có gói liệu trình')).toBeTruthy();
  });

  it.each([403, 404, 500])('a %s list read shows an alert and no numbers', async (status) => {
    setup({ list: () => problem(status, 'X') });
    expect(await screen.findByText('Không tải được liệu trình.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
    expect(text()).not.toMatch(/\d\/\d/);
  });
});

describe('packages tab: usage history', () => {
  it('asks for usages only after the card is opened, and pages them', async () => {
    const calls = setup({
      list: () => page([pkg({ lines: [['Peel da', 6, 1]] })]),
      usages: (c) =>
        c.search.includes('cursor=u2')
          ? page([usage(41, { kind: 'manual_use', reason: 'Khách đến không hẹn' })])
          : page([usage(40, { reversed: true }), usage(42, { kind: 'manual_reversal' })], 'u2'),
    });
    const toggle = await screen.findByRole('button', { name: /Lượt dùng/ });
    const usageCalls = () => calls.filter((c) => c.path.endsWith('/usages'));
    expect(usageCalls()).toHaveLength(0);
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    await userEvent.click(toggle);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(await screen.findByText('Đã hoàn')).toBeTruthy();
    expect(usageCalls()).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Xem thêm lượt' }));
    expect(await screen.findByText('Lý do: Khách đến không hẹn')).toBeTruthy();
    expect(usageCalls()[1]?.search).toContain('cursor=u2');
  });

  it('shows an error with retry when the history fails', async () => {
    setup({
      list: () => page([pkg({ lines: [['Peel da', 6, 1]] })]),
      usages: () => problem(500, 'X'),
    });
    await userEvent.click(await screen.findByRole('button', { name: /Lượt dùng/ }));
    expect(await screen.findByText('Không tải được lượt dùng.')).toBeTruthy();
  });

  const openHistory = async (...rows: ReturnType<typeof usage>[]) => {
    setup({
      list: () => page([pkg({ lines: [['Peel da', 6, 1]] })]),
      usages: () => page(rows),
    });
    await userEvent.click(await screen.findByRole('button', { name: /Lượt dùng/ }));
  };

  it.each([
    ['conversion', 'Đổi thành số dư', 'Đổi 3 buổi'],
    ['conversion_reversal', 'Hoàn quy đổi', 'Trả lại 3 buổi'],
  ])('a %s row names its kind and its sessions (S33-01c)', async (kind, label, sessions) => {
    await openHistory(usage(45, { kind, sessions: 3 }));
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.getByText(sessions)).toBeTruthy();
    expect(screen.queryByText('Đã hoàn')).toBeNull();
  });

  it('marks a reversed conversion "Đã hoàn"', async () => {
    await openHistory(usage(46, { kind: 'conversion', sessions: 3, reversed: true }));
    expect(await screen.findByText('Đã hoàn')).toBeTruthy();
    expect(screen.getByText('Đổi 3 buổi')).toBeTruthy();
  });

  it('shows no converted sessions on a plain use', async () => {
    await openHistory(usage(47));
    expect(await screen.findByText('Tự động')).toBeTruthy();
    expect(text()).not.toMatch(/(Đổi|Trả lại) .*buổi/);
    expect(text()).not.toContain('Cộng số dư');
  });

  it.each([
    [600_000, 'Cộng số dư 600.000đ'],
    [0, 'Cộng số dư 0đ'],
  ])('a conversion that granted %i names the balance (S33-05e)', async (balanceVnd, label) => {
    await openHistory(usage(48, { kind: 'conversion', sessions: 3, balanceVnd }));
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.getByText('Đổi 3 buổi')).toBeTruthy();
  });

  it('says so when the package has no usage', async () => {
    await openHistory();
    expect(await screen.findByText('Chưa có lượt nào.')).toBeTruthy();
  });
});

describe('packages tab: a time package (S31-03)', () => {
  const timePackage = () => ({
    ...pkg({ title: 'Gói 30 ngày', expiresOn: '2027-01-22', lines: [['Peel da', 1, 0]] }),
    kind: 'time' as const,
    validDays: 30,
    totalSessions: null,
    usedSessions: 7,
    remainingSessions: null,
    nearEmpty: false,
    displayStatus: 'active' as const,
    items: [
      {
        id: uid(901),
        serviceId: uid(902),
        serviceName: 'Peel da',
        sessionsIncluded: null,
        used: 7,
        remaining: null,
      },
    ],
  });

  it('shows the used count without a total or a progress bar', async () => {
    setup({ list: () => page([timePackage()]) });
    expect(await screen.findByText('Đã dùng 7 buổi (không giới hạn)')).toBeTruthy();
    expect(screen.getByText('Peel da: đã dùng 7 buổi (không giới hạn)')).toBeTruthy();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(text()).not.toContain('Sắp hết');
  });

  it('offers its line for a manual use', async () => {
    setup({
      list: () => page([timePackage()]),
      permissions: { 'customer.package': ownerMe.permissions['tenant.settings'] },
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Trừ 1 buổi' }));
    expect(screen.getByRole('option', { name: 'Peel da (không giới hạn)' })).toBeTruthy();
  });
});

describe('packages tab: the walk-in button (S30-03c)', () => {
  const ALL = ownerMe.permissions['tenant.settings'];
  const walkIn = { 'customer.view': ALL, 'appointment.create': ALL, 'appointment.approve': ALL };
  const name = 'Khách đến, dùng dịch vụ';

  it('is shown next to the list and in the empty state with the three permissions', async () => {
    setup({ list: () => page([pkg({ lines: [['Peel da', 6, 1]] })]), permissions: walkIn });
    expect(await screen.findByRole('button', { name })).toBeTruthy();
    cleanup();
    setup({ permissions: walkIn });
    await screen.findByText('Chưa có gói liệu trình');
    expect(await screen.findByRole('button', { name })).toBeTruthy();
  });

  it('is absent with customer.package alone', async () => {
    setup({
      list: () => page([pkg({ lines: [['Peel da', 6, 1]] })]),
      permissions: { 'customer.package': ALL },
    });
    expect(await screen.findByRole('button', { name: 'Trừ 1 buổi' })).toBeTruthy();
    expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('keeps the dialog and its key when the list fails to refetch after an uncertain send', async () => {
    let down = false;
    const bought = pkg({ lines: [['Peel da', 6, 1]] });
    const serviceId = bought.items[0]!.serviceId;
    const calls = mockApi((c) => {
      if (c.path === '/me')
        return json({ ...ownerMe, permissions: { ...walkIn, 'customer.package': ALL } });
      if (c.path.endsWith('/services'))
        return json({
          items: [
            { enabled: true, service: { id: serviceId, name: 'Peel da', resourceKind: null } },
          ],
        });
      if (c.path.endsWith('/availability'))
        return json({ performers: [], slots: [], reason: null });
      if (c.path.endsWith('/walk-in')) {
        down = true;
        return problem(500, 'INTERNAL');
      }
      if (c.path === `/customers/${ID}`)
        return json({
          id: ID,
          fullName: 'Ngọc',
          displayName: 'Ngọc',
          nickname: null,
          phone: null,
          tier: 'loyal',
          stage: 'consulting',
          source: 'zalo',
          tags: [],
          assignees: [],
          identities: [],
          conversations: [],
          canEdit: false,
          canRevealPhone: false,
          avatarUrl: null,
          optedOut: false,
        });
      if (!c.path.endsWith('/packages')) return undefined;
      return down ? problem(500, 'INTERNAL') : page([bought]);
    });
    renderScreen(<CustomerProfile id={ID} initialTab="packages" />);
    await userEvent.click(await screen.findByRole('button', { name }));
    await userEvent.selectOptions(screen.getByLabelText('Cơ sở'), uid(2));
    await userEvent.click(await screen.findByRole('radio', { name: /Peel da/ }));
    await userEvent.click(screen.getByRole('button', { name: 'Hoàn thành luôn' }));
    expect(await screen.findByText('Không tải được liệu trình.')).toBeTruthy();
    await userEvent.click(await screen.findByRole('button', { name: 'Gửi lại' }));
    const sent = () => calls.filter((c) => c.method === 'POST');
    await waitFor(() => expect(sent()).toHaveLength(2));
    expect(sent()[1]!.headers['idempotency-key']).toBe(sent()[0]!.headers['idempotency-key']);
  });
});
