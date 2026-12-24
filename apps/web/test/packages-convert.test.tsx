// @vitest-environment jsdom
// S33-05b, S33-05e; invariants 2, 11: "Quy đổi buổi" turns the remaining sessions of a paid package
// into balance and "Hoàn quy đổi" undoes one conversion. The server decides; the dialogs only refuse
// what they can already tell.
import { summarizeCustomerPackage } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PackagesTab } from '../components/packages/packages-tab';
import { BILLING_KEYS } from '../lib/billing/queries';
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
const UNDO = 'Hoàn quy đổi';
const OLD = ['Trừ 1 buổi', 'Hoàn 1 buổi', 'Sửa', 'Hủy gói'];

interface Spec {
  kind?: 'sessions' | 'time';
  status?: 'active' | 'completed' | 'cancelled';
  expiresOn?: string | null;
  branchId?: string | null;
  referencePriceVnd?: number | null;
  /** Sessions included, used and the line price of the two lines. */
  a?: [number, number, number | null];
  b?: [number, number, number | null];
  /** Sessions of the first line turned into balance. */
  converted?: number;
}
function pkg(spec: Spec = {}) {
  const kind = spec.kind ?? 'sessions';
  const status = spec.status ?? 'active';
  const expiresOn = spec.expiresOn ?? null;
  const line = (
    id: string,
    n: number,
    name: string,
    values: [number, number, number | null],
    converted = 0,
  ) => ({
    id,
    serviceId: uid(n),
    serviceName: name,
    sessionsIncluded: kind === 'time' ? null : values[0],
    used: values[1],
    remaining: kind === 'time' ? null : values[0] - values[1] - converted,
    priceVnd: values[2],
  });
  const items = [
    line(A, 31, 'Peel da', spec.a ?? [5, 1, 1_000_000], spec.converted),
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
    ...summarizeCustomerPackage({
      kind,
      status,
      expiresOn,
      vnToday: '2026-12-17',
      items: items.map((item) => ({
        ...item,
        converted: item.id === A ? (spec.converted ?? 0) : 0,
      })),
    }),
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
  usages?: (call: Call) => Response | Promise<Response>;
  client?: QueryClient;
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
    if (c.path === `/customers/${ID}/packages/${PKG}/usages`)
      return options.usages?.(c) ?? page([]);
    return undefined;
  });
  renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />, options.client);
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
    return [...OLD, CONVERT, UNDO].filter((name) => screen.queryByRole('button', { name }));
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

describe('undo a conversion (S33-05e)', () => {
  const usage = (n: number, over: Record<string, unknown> = {}) => ({
    id: uid(200 + n),
    itemId: A,
    serviceName: 'Peel da',
    kind: 'conversion',
    appointmentId: null,
    reversesUsageId: null,
    reversed: false,
    reason: null,
    sessions: 3,
    balanceVnd: 600_000,
    actorUserId: uid(1),
    actorName: 'Lan',
    createdAt: '2026-12-10T03:00:00.000Z',
    ...over,
  });
  const rows = [
    usage(1, { kind: 'auto', sessions: null, balanceVnd: null }),
    usage(2, { reversed: true }),
    usage(3, { reason: 'Khách đổi ý' }),
  ];
  const converted = (spec: Spec = {}) => pkg({ converted: 3, ...spec });
  const start = (options: Options = {}) =>
    setup({ packages: [converted()], usages: () => page(rows), ...options });
  const openUndo = async () => userEvent.click(await screen.findByRole('button', { name: UNDO }));
  const confirm = () =>
    dialog().getByRole<HTMLButtonElement>('button', { name: 'Xác nhận hoàn quy đổi' });
  const pickAndFill = async () => {
    await userEvent.click(await dialog().findByRole('radio'));
    fill('Lý do', ' Đổi nhầm ');
  };

  it.each([
    ['without customer.refund', { 'customer.view': ALL, 'customer.package': ALL }],
    [
      'with customer.refund at Q1 only, on a package of Q3',
      { 'customer.view': ALL, 'customer.package': ALL, 'customer.refund': AT_Q1 },
    ],
  ] as [string, Record<string, typeof ALL>][])('%s: no button', async (_name, permissions) => {
    start({ permissions, packages: [converted({ branchId: Q3 })] });
    // "Sửa" proves that /me has been read.
    await screen.findByRole('button', { name: 'Sửa' });
    expect(screen.queryByRole('button', { name: UNDO })).toBeNull();
  });

  it('nothing converted: no button', async () => {
    start({ packages: [pkg()] });
    await screen.findByRole('button', { name: CONVERT });
    expect(screen.queryByRole('button', { name: UNDO })).toBeNull();
  });

  it('customer.refund alone, completed package: only "Hoàn quy đổi"', async () => {
    start({
      packages: [converted({ status: 'completed', a: [5, 2, 1_000_000], b: [3, 3, 300_000] })],
    });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    expect(await screen.findByRole('button', { name: UNDO })).toBeTruthy();
    expect(screen.queryByRole('button', { name: CONVERT })).toBeNull();
  });

  it('offers only the conversion not yet reversed, with its sessions, amount and reason', async () => {
    start();
    await openUndo();
    const radios = await dialog().findAllByRole<HTMLInputElement>('radio');
    expect(radios.map((r) => r.value)).toEqual([uid(203)]);
    expect(dialog().getByText(/10\/12\/2026 · Peel da · 3 buổi · 600\.000đ/)).toBeTruthy();
    expect(dialog().getByText('Lý do: Khách đổi ý')).toBeTruthy();
    expect(dialog().getByText('Chỉ hoàn được khi khách chưa dùng số dư này.')).toBeTruthy();
  });

  it('sends one POST with the reason, refetches packages and billing, and closes', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const stale = [BILLING_KEYS.orders(ID), ['customers', 'timeline', ID]];
    const calls = start({ client });
    await openUndo();
    await pickAndFill();
    // Seeded after sign-in: AuthProvider clears the query cache on every session boundary.
    for (const key of stale) client.setQueryData(key, { pages: [], pageParams: [] });
    const reads = () => calls.filter((c) => c.path === `/customers/${ID}/packages`).length;
    const before = reads();
    expect(stale.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([false, false]);
    await userEvent.click(confirm());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]!.path).toBe(
      `/customers/${ID}/packages/${PKG}/conversions/${uid(203)}/reverse`,
    );
    expect(writes(calls)[0]!.body).toEqual({ reason: 'Đổi nhầm' });
    expect(await screen.findByText('Đã hoàn quy đổi')).toBeTruthy();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
    expect(stale.map((key) => client.getQueryState(key)?.isInvalidated)).toEqual([true, true]);
  });

  it('nothing left to undo: says so and sends nothing', async () => {
    const calls = start({ usages: () => page(rows.slice(0, 2)) });
    await openUndo();
    expect(await dialog().findByText('Không có lượt quy đổi nào để hoàn.')).toBeTruthy();
    fill('Lý do', 'Đổi nhầm');
    await userEvent.click(confirm());
    expect(writes(calls)).toHaveLength(0);
  });

  it.each([
    ['no pick', false, 'Đổi nhầm'],
    ['no reason', true, '   '],
  ])('%s: shows the error and sends nothing', async (_name, picked, reason) => {
    const calls = start();
    await openUndo();
    const radio = await dialog().findByRole('radio');
    if (picked) await userEvent.click(radio);
    fill('Lý do', reason);
    await userEvent.click(confirm());
    expect(await dialog().findByText('Chọn đủ thông tin và nhập lý do.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it('a double click sends one POST', async () => {
    let resolve!: (response: Response) => void;
    const calls = start({ write: () => new Promise<Response>((r) => (resolve = r)) });
    await openUndo();
    await pickAndFill();
    await userEvent.click(confirm());
    await userEvent.click(confirm());
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await act(async () => resolve(json({}, 200)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
  });

  it.each([
    [
      409,
      'PACKAGE_CONVERSION_BALANCE_USED',
      'Khách đã dùng số dư từ lượt quy đổi này nên không hoàn được.',
    ],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu. Tải lại trang rồi thử lại.'],
  ])('%i %s shows its text, stays open, no retry', async (status, code, text) => {
    const calls = start({ write: () => problem(status, code) });
    await openUndo();
    await pickAndFill();
    await userEvent.click(confirm());
    expect(await dialog().findByText(text)).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('a failed read of the usages can be retried and locks the form', async () => {
    let failed = false;
    const calls = start({
      usages: () => {
        if (failed) return page(rows);
        failed = true;
        return problem(500, 'x');
      },
    });
    await openUndo();
    expect(await dialog().findByText('Không tải được lượt dùng.')).toBeTruthy();
    expect(confirm().disabled).toBe(true);
    fill('Lý do', 'Đổi nhầm');
    await userEvent.click(confirm());
    expect(writes(calls)).toHaveLength(0);
    await userEvent.click(dialog().getByRole('button', { name: 'Thử lại' }));
    expect(await dialog().findByRole('radio')).toBeTruthy();
    expect(confirm().disabled).toBe(false);
  });

  it('says there is nothing to undo only after the last page', async () => {
    start({
      usages: (c) =>
        c.search.includes('cursor=u2') ? page([rows[1]]) : page(rows.slice(0, 1), 'u2'),
    });
    await openUndo();
    const more = await dialog().findByRole('button', { name: 'Xem thêm lượt' });
    expect(dialog().queryByText('Không có lượt quy đổi nào để hoàn.')).toBeNull();
    await userEvent.click(more);
    expect(await dialog().findByText('Không có lượt quy đổi nào để hoàn.')).toBeTruthy();
  });

  it('"Xem thêm lượt" reads the next page', async () => {
    start({
      usages: (c) =>
        c.search.includes('cursor=u2') ? page([usage(4)]) : page(rows.slice(0, 2), 'u2'),
    });
    await openUndo();
    await userEvent.click(await dialog().findByRole('button', { name: 'Xem thêm lượt' }));
    expect((await dialog().findByRole<HTMLInputElement>('radio')).value).toBe(uid(204));
  });
});
