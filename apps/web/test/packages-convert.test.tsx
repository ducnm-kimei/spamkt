// @vitest-environment jsdom
// S33-05b; invariants 2, 11: "Quy đổi buổi" turns the remaining sessions of a paid package into
// balance. The server decides; the dialog only refuses what it can already tell.
import { summarizeCustomerPackage } from '@spamkt/shared';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(70);
const PKG = uid(300);
const A = uid(101);
const B = uid(102);
const Q1 = uid(2);
const Q3 = uid(3);
const ORDER = uid(400);
const ALL = { all: true, branchIds: [] as string[], assigned: false, own: false };
const AT_Q1 = { ...ALL, all: false, branchIds: [Q1] };
const CONVERT = 'Quy đổi buổi';
const OLD = ['Trừ 1 buổi', 'Hoàn 1 buổi', 'Sửa', 'Hủy gói'];

interface Spec {
  kind?: 'sessions' | 'time';
  status?: 'active' | 'cancelled';
  expiresOn?: string | null;
  branchId?: string | null;
  referencePriceVnd?: number | null;
  /** Sessions included, used and the line price of the two lines. */
  a?: [number, number, number | null];
  b?: [number, number, number | null];
}
function pkg(spec: Spec = {}) {
  const kind = spec.kind ?? 'sessions';
  const status = spec.status ?? 'active';
  const expiresOn = spec.expiresOn ?? null;
  const line = (id: string, n: number, name: string, values: [number, number, number | null]) => ({
    id,
    serviceId: uid(n),
    serviceName: name,
    sessionsIncluded: kind === 'time' ? null : values[0],
    used: values[1],
    remaining: kind === 'time' ? null : values[0] - values[1],
    priceVnd: values[2],
  });
  const items = [
    line(A, 31, 'Peel da', spec.a ?? [5, 1, 1_000_000]),
    line(B, 32, 'Tư vấn', spec.b ?? [3, 0, 300_000]),
  ];
  return {
    id: PKG,
    title: 'Gói 8 buổi',
    branchId: spec.branchId ?? null,
    branchName: null,
    expiresOn,
    referencePriceVnd: spec.referencePriceVnd ?? null,
    internalNote: null,
    status,
    cancelReason: null,
    version: 3,
    createdBy: uid(1),
    createdByName: 'Lan',
    createdAt: '2026-12-01T03:00:00.000Z',
    items,
    kind,
    validDays: null,
    ...summarizeCustomerPackage({ kind, status, expiresOn, vnToday: '2026-12-17', items }),
  };
}

const order = (id: string, customerPackageId: string | null) => ({
  id,
  branchId: Q1,
  branchName: 'Cơ sở Q1',
  cancelReason: null,
  createdAt: '2026-12-01T03:00:00.000Z',
  createdBy: uid(1),
  createdByName: 'Lan',
  items: [
    {
      id: uid(410),
      kind: 'package',
      customerPackageId,
      packageTitle: 'Gói 8 buổi',
      quantity: 1,
      unitPriceVnd: 1_300_000,
      serviceId: null,
      serviceName: null,
      productId: null,
      productName: null,
      voucherId: null,
      voucherName: null,
      faceValueVnd: null,
      validDays: null,
    },
  ],
  status: 'active',
  totalVnd: 1_300_000,
  version: 1,
});
const payment = (amountVnd: number) => ({
  id: uid(420),
  actorName: 'Lan',
  actorUserId: uid(1),
  amountVnd,
  branchId: Q1,
  branchName: 'Cơ sở Q1',
  createdAt: '2026-12-01T03:00:00.000Z',
  kind: 'payment',
  method: 'cash',
  orderId: ORDER,
  reason: null,
  reversed: false,
  reversesPaymentId: null,
});
const page = (items: unknown[], nextCursor: string | null = null) => json({ items, nextCursor });

interface Options {
  permissions?: Record<string, typeof ALL>;
  packages?: unknown[];
  write?: () => Response | Promise<Response>;
  orders?: (call: Call) => Response | Promise<Response>;
  payments?: () => Response | Promise<Response>;
}
function setup(options: Options = {}) {
  const permissions = options.permissions ?? { 'customer.view': ALL, 'customer.refund': ALL };
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.write?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === `/customers/${ID}/packages`) return page(options.packages ?? [pkg()]);
    if (c.path === `/customers/${ID}/orders`)
      return options.orders?.(c) ?? page([order(ORDER, PKG)]);
    if (c.path === `/customers/${ID}/payments`)
      return options.payments?.() ?? page([payment(1_300_000)]);
    return undefined;
  });
  renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const writes = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const dialog = () => within(screen.getByRole('dialog'));
const field = (label: string) => dialog().getByLabelText<HTMLInputElement>(label);
const fill = (label: string, value: string) =>
  fireEvent.change(field(label), { target: { value } });
const SESSIONS = 'Số buổi';
const VALUE = 'Giá mỗi buổi (đ)';
const send = () => dialog().getByRole<HTMLButtonElement>('button', { name: 'Xác nhận quy đổi' });
/** Opens the dialog. */
const open = async () => userEvent.click(await screen.findByRole('button', { name: CONVERT }));
/** Opens the dialog and waits until the order is known to be paid. */
const openReady = async () => {
  await open();
  await waitFor(() => expect(send().disabled).toBe(false));
};

describe('button', () => {
  const shown = async () => {
    await screen.findByText('Gói 8 buổi');
    return [...OLD, CONVERT].filter((name) => screen.queryByRole('button', { name }));
  };
  const showAll = async () =>
    userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));

  it('customer.package without customer.refund: only the old buttons', async () => {
    setup({ permissions: { 'customer.view': ALL, 'customer.package': ALL } });
    expect(await shown()).toEqual(OLD);
  });

  it('customer.refund alone: only "Quy đổi buổi"', async () => {
    setup();
    expect(await screen.findByRole('button', { name: CONVERT })).toBeTruthy();
    expect(await shown()).toEqual([CONVERT]);
  });

  it('customer.refund at Q1: hidden on a package of Q3', async () => {
    // The old buttons prove that /me has been read.
    setup({
      permissions: { 'customer.view': ALL, 'customer.package': ALL, 'customer.refund': AT_Q1 },
      packages: [pkg({ branchId: Q3 })],
    });
    await screen.findByRole('button', { name: 'Sửa' });
    expect(await shown()).toEqual(OLD);
  });

  it.each([null, Q1])(
    'customer.refund at Q1: shown on a package of branch %s',
    async (branchId) => {
      setup({
        permissions: { 'customer.view': ALL, 'customer.refund': AT_Q1 },
        packages: [pkg({ branchId })],
      });
      expect(await screen.findByRole('button', { name: CONVERT })).toBeTruthy();
    },
  );

  it.each([
    ['time', { kind: 'time' }],
    ['cancelled', { status: 'cancelled' }],
    ['expired', { expiresOn: '2026-12-01' }],
    ['used up', { a: [5, 5, null], b: [3, 3, null] }],
  ] as [string, Spec][])('%s package: no button', async (_name, spec) => {
    setup({
      permissions: { 'customer.view': ALL, 'customer.package': ALL, 'customer.refund': ALL },
      packages: [pkg(spec)],
    });
    // "Tạo gói" proves that /me has been read.
    await screen.findByRole('button', { name: 'Tạo gói' });
    await showAll();
    expect(await shown()).not.toContain(CONVERT);
  });
});

describe('order of the package', () => {
  it.each([
    [
      'still owed',
      { payments: () => page([payment(1_299_999)]) },
      'Đơn của gói chưa trả đủ tiền nên chưa quy đổi được.',
    ],
    [
      'without an order',
      { orders: () => page([order(ORDER, null)]) },
      'Gói không thuộc đơn nào đang hiệu lực nên không quy đổi được.',
    ],
  ] as [string, Options, string][])(
    '%s: says so and sends nothing',
    async (_name, options, text) => {
      const calls = setup(options);
      await open();
      expect(await dialog().findByText(text)).toBeTruthy();
      expect(send().disabled).toBe(true);
      fill('Lý do', 'Khách đổi ý');
      await userEvent.click(send());
      expect(writes(calls)).toHaveLength(0);
    },
  );

  it('is locked while the payments load', async () => {
    let resolve!: (response: Response) => void;
    setup({ payments: () => new Promise<Response>((r) => (resolve = r)) });
    await open();
    await waitFor(() => expect(resolve).toBeTypeOf('function'));
    expect(send().disabled).toBe(true);
    await act(async () => resolve(page([payment(1_300_000)])));
    await waitFor(() => expect(send().disabled).toBe(false));
  });

  it('reads the second order page when the order is not on the first', async () => {
    const calls = setup({
      orders: (c) =>
        c.search.includes('cursor=o2')
          ? page([order(ORDER, PKG)])
          : page([order(uid(401), null)], 'o2'),
    });
    await openReady();
    expect(calls.some((c) => c.path.endsWith('/orders') && c.search.includes('cursor=o2'))).toBe(
      true,
    );
    expect(dialog().queryByText(/không thuộc đơn nào/)).toBeNull();
  });

  it.each([
    ['payments', { payments: () => problem(500, 'x') }],
    ['orders', { orders: () => problem(500, 'x') }],
  ] as [string, Options][])(
    'a failed read of the %s leaves it to the server',
    async (_n, options) => {
      const calls = setup(options);
      await openReady();
      fill('Lý do', 'Khách đổi ý');
      await userEvent.click(send());
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
    },
  );
});

describe('form', () => {
  it('sends one POST with the typed values and the version, then refetches and closes', async () => {
    const calls = setup();
    await openReady();
    const reads = (path: string) =>
      calls.filter((c) => c.path === `/customers/${ID}/${path}`).length;
    const before = reads('packages');
    fill(SESSIONS, '2');
    fill(VALUE, '200.000');
    fill('Lý do', '  Khách đổi ý ');
    expect(dialog().getByText('Cộng vào số dư: 400.000đ')).toBeTruthy();
    await userEvent.click(send());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]!.path).toBe(`/customers/${ID}/packages/${PKG}/convert`);
    expect(writes(calls)[0]!.body).toEqual({
      branchId: Q1,
      itemId: A,
      sessions: 2,
      valuePerSessionVnd: 200_000,
      reason: 'Khách đổi ý',
      version: 3,
    });
    expect(await screen.findByText('Đã quy đổi buổi')).toBeTruthy();
    await waitFor(() => expect(reads('packages')).toBeGreaterThan(before));
  });

  it('lists only lines with sessions left and suggests the price per session', async () => {
    setup({ packages: [pkg({ a: [5, 5, 500_000], b: [3, 0, 1_000_000] })] });
    await openReady();
    const lines = within(field('Dịch vụ')).getAllByRole('option');
    expect(lines.map((o) => o.textContent)).toEqual(['Tư vấn (còn 3)']);
    expect(field(SESSIONS).value).toBe('1');
    expect(field(VALUE).value).toBe('333333');
    expect(dialog().getByText('Gợi ý theo giá gói: 333.333đ')).toBeTruthy();
  });

  it('a package without a price: the value is empty and has to be typed', async () => {
    const calls = setup({ packages: [pkg({ a: [5, 1, null], b: [3, 0, null] })] });
    await openReady();
    expect(field(VALUE).value).toBe('');
    expect(dialog().queryByText(/Gợi ý theo giá gói/)).toBeNull();
    fill('Lý do', 'Khách đổi ý');
    await userEvent.click(send());
    expect(await dialog().findByText('Chọn đủ thông tin và nhập lý do.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it('another line refills the value, unless it was typed', async () => {
    setup();
    await openReady();
    expect(field(VALUE).value).toBe('200000');
    fill('Dịch vụ', B);
    expect(field(VALUE).value).toBe('100000');
    fill(VALUE, '150000');
    fill('Dịch vụ', A);
    expect(field(VALUE).value).toBe('150000');
  });

  it('a value of 0 takes the sessions only', async () => {
    const calls = setup();
    await openReady();
    fill(VALUE, '0');
    fill('Lý do', 'Khách bỏ buổi');
    expect(dialog().getByText('Giá 0đ: chỉ trừ buổi, không cộng số dư.')).toBeTruthy();
    expect(dialog().queryByText(/Cộng vào số dư/)).toBeNull();
    await userEvent.click(send());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({ sessions: 1, valuePerSessionVnd: 0 });
  });

  it.each([
    ['0', 'Khách đổi ý'],
    ['5', 'Khách đổi ý'],
    ['1.5', 'Khách đổi ý'],
    ['', 'Khách đổi ý'],
    ['1', '   '],
  ])('refuses %j sessions with reason %j', async (sessions, reason) => {
    const calls = setup();
    await openReady();
    fill(SESSIONS, sessions);
    fill('Lý do', reason);
    await userEvent.click(send());
    expect(await dialog().findByText('Chọn đủ thông tin và nhập lý do.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it('offers only the branches customer.refund covers', async () => {
    const calls = setup({
      permissions: {
        'customer.view': ALL,
        'customer.refund': { ...AT_Q1, branchIds: [Q3] },
      },
    });
    await openReady();
    const branches = within(field('Cơ sở')).getAllByRole('option');
    expect(branches.map((o) => o.textContent)).toEqual(['Cơ sở Q3']);
    fill('Lý do', 'Khách đổi ý');
    await userEvent.click(send());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({ branchId: Q3 });
  });

  it('starts from the branch of the package', async () => {
    setup({ packages: [pkg({ branchId: Q3 })] });
    await openReady();
    expect(field('Cơ sở').value).toBe(Q3);
  });

  it('a double click sends one POST', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup({ write: () => new Promise<Response>((r) => (resolve = r)) });
    await openReady();
    fill('Lý do', 'Khách đổi ý');
    await userEvent.click(send());
    await userEvent.click(send());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await act(async () => resolve(json({}, 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
  });

  it.each([
    [409, 'VERSION_CONFLICT', /vừa được sửa ở nơi khác/],
    [409, 'PACKAGE_ORDER_UNPAID', 'Chỉ quy đổi được gói thuộc đơn đã trả đủ tiền.'],
    [409, 'PACKAGE_NOT_CONVERTIBLE', 'Gói này không quy đổi được.'],
    [409, 'PACKAGE_SESSIONS_INSUFFICIENT', /Không đủ buổi để quy đổi/],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền làm việc này.'],
    [404, 'NOT_FOUND', /Không tìm thấy dữ liệu/],
  ] as [number, string, string | RegExp][])(
    '%i %s shows its text, stays open, no retry',
    async (status, code, text) => {
      const calls = setup({ write: () => problem(status, code) });
      await openReady();
      fill('Lý do', 'Khách đổi ý');
      await userEvent.click(send());
      expect(await dialog().findByText(text)).toBeTruthy();
      expect(writes(calls)).toHaveLength(1);
      expect(screen.getByRole('dialog')).toBeTruthy();
    },
  );
});
