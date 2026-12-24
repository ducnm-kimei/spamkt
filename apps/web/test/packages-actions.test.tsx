// @vitest-environment jsdom
// S13-02c; invariants 2, 8: cancel, use and reverse dialogs of the "Liệu trình" tab.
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
const ALL = { all: true, branchIds: [], assigned: false, own: false };

type Status = 'active' | 'cancelled';
function pkg(over: { status?: Status; usedA?: number; expiresOn?: string | null } = {}) {
  const status = over.status ?? 'active';
  const usedA = over.usedA ?? 2;
  const expiresOn = over.expiresOn ?? null;
  const items = [
    {
      id: A,
      serviceId: uid(31),
      serviceName: 'Peel da',
      sessionsIncluded: 2,
      used: usedA,
      remaining: 2 - usedA,
      priceVnd: null,
    },
    {
      id: B,
      serviceId: uid(32),
      serviceName: 'Tư vấn',
      sessionsIncluded: 3,
      used: 1,
      remaining: 2,
      priceVnd: null,
    },
  ];
  return {
    id: PKG,
    title: 'Gói 5 buổi',
    branchId: null,
    branchName: null,
    expiresOn,
    referencePriceVnd: null,
    internalNote: null,
    status,
    cancelReason: null,
    version: 3,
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

const usage = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(200 + n),
  itemId: A,
  serviceName: 'Peel da',
  kind: 'auto',
  reversesUsageId: null,
  reversed: false,
  reason: null,
  sessions: null,
  balanceVnd: null,
  actorName: 'Lan',
  createdAt: '2026-12-10T03:00:00.000Z',
  ...over,
});

interface Options {
  permissions?: string[];
  packages?: unknown[];
  write?: () => Response | Promise<Response>;
  usages?: (cursor: string | null) => unknown;
}
function setup(options: Options = {}) {
  const permissions = Object.fromEntries(
    (options.permissions ?? ['customer.view', 'customer.package']).map((p) => [p, ALL]),
  );
  const calls = mockApi((c) => {
    if (c.method === 'POST') return options.write?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === `/customers/${ID}/packages`)
      return json({ items: options.packages ?? [pkg()], nextCursor: null });
    if (c.path === `/customers/${ID}/packages/${PKG}/usages`) {
      const cursor = new URLSearchParams(c.search).get('cursor');
      return json(options.usages?.(cursor) ?? { items: [], nextCursor: null });
    }
    return undefined;
  });
  renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const writes = (calls: Calls) => calls.filter((c) => c.method === 'POST');
const dialog = () => within(screen.getByRole('dialog'));
const fillReason = (value: string) =>
  fireEvent.change(dialog().getByLabelText('Lý do'), { target: { value } });
const submit = (name: string) => userEvent.click(dialog().getByRole('button', { name }));
const open = async (name: string) => userEvent.click(await screen.findByRole('button', { name }));

describe('cancel', () => {
  it.each(['', '   '])('refuses reason %j without a POST', async (reason) => {
    const calls = setup();
    await open('Hủy gói');
    fillReason(reason);
    await submit('Xác nhận hủy');
    expect(await dialog().findByText('Chọn đủ thông tin và nhập lý do.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it('sends the reason and version, toasts and refetches', async () => {
    const calls = setup();
    await open('Hủy gói');
    fillReason('  Khách đổi ý ');
    const reads = () => calls.filter((c) => c.path === `/customers/${ID}/packages`).length;
    const before = reads();
    await submit('Xác nhận hủy');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]!.path).toBe(`/customers/${ID}/packages/${PKG}/cancel`);
    expect(writes(calls)[0]!.body).toEqual({ reason: 'Khách đổi ý', version: 3 });
    expect(await screen.findByText('Đã hủy gói')).toBeTruthy();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it.each([
    [409, 'PACKAGE_NOT_ACTIVE', /không còn hiệu lực/],
    [409, 'VERSION_CONFLICT', /vừa được sửa ở nơi khác/],
    [404, 'NOT_FOUND', /Không tìm thấy dữ liệu/],
    [500, 'x', /Chưa rõ đã lưu hay chưa/],
  ])('%i %s shows its text, stays open, no retry', async (status, code, text) => {
    const calls = setup({ write: () => problem(status, code) });
    await open('Hủy gói');
    fillReason('Lý do');
    await submit('Xác nhận hủy');
    expect(await dialog().findByText(text)).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('use one session', () => {
  it('lists only lines with sessions left', async () => {
    setup();
    await open('Trừ 1 buổi');
    const options = dialog().getAllByRole('option');
    expect(options.map((o) => o.textContent)).toEqual(['Tư vấn (còn 2)']);
  });

  it('refuses a blank reason, then sends itemId and reason once on a double click', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup({ write: () => new Promise<Response>((r) => (resolve = r)) });
    await open('Trừ 1 buổi');
    await submit('Xác nhận trừ');
    expect(await dialog().findByText('Chọn đủ thông tin và nhập lý do.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
    fillReason('Khách đến làm');
    await submit('Xác nhận trừ');
    await submit('Xác nhận trừ');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.path).toBe(`/customers/${ID}/packages/${PKG}/usages`);
    expect(writes(calls)[0]!.body).toEqual({ itemId: B, reason: 'Khách đến làm' });
    await act(async () => resolve(json({}, 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(await screen.findByText('Đã trừ 1 buổi')).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
  });

  it('409 PACKAGE_EXHAUSTED shows its text and stays open', async () => {
    const calls = setup({ write: () => problem(409, 'PACKAGE_EXHAUSTED') });
    await open('Trừ 1 buổi');
    fillReason('Lý do');
    await submit('Xác nhận trừ');
    expect(await dialog().findByText('Dòng này đã hết buổi.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
  });
});

describe('reverse one usage', () => {
  const rows = [
    usage(1),
    usage(2, { kind: 'manual_use', reason: 'Làm bù' }),
    usage(3, { kind: 'manual_reversal', reversesUsageId: uid(201) }),
    usage(4, { reversed: true }),
    usage(5, { reversesUsageId: uid(204) }),
  ];

  it('offers radios only for unreversed original usages', async () => {
    setup({ usages: () => ({ items: rows, nextCursor: null }) });
    await open('Hoàn 1 buổi');
    const radios = await dialog().findAllByRole('radio');
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual([uid(201), uid(202)]);
    expect(dialog().getByText(/Lý do: Làm bù/)).toBeTruthy();
  });

  it('refuses without a pick, then sends only the reason to the usage reverse route', async () => {
    const calls = setup({ usages: () => ({ items: rows, nextCursor: null }) });
    await open('Hoàn 1 buổi');
    await dialog().findAllByRole('radio');
    fillReason('Nhầm lượt');
    await submit('Xác nhận hoàn');
    expect(await dialog().findByText('Chọn đủ thông tin và nhập lý do.')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
    await userEvent.click(dialog().getAllByRole('radio')[1]!);
    await submit('Xác nhận hoàn');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]!.path).toBe(
      `/customers/${ID}/packages/${PKG}/usages/${uid(202)}/reverse`,
    );
    expect(writes(calls)[0]!.body).toEqual({ reason: 'Nhầm lượt' });
    expect(await screen.findByText('Đã hoàn 1 buổi')).toBeTruthy();
  });

  it.each([
    [409, 'PACKAGE_USAGE_ALREADY_REVERSED', 'Lượt này đã được hoàn.'],
    [409, 'PACKAGE_USAGE_NOT_REVERSIBLE', 'Lượt này không hoàn được.'],
    [404, 'NOT_FOUND', 'Không tìm thấy dữ liệu. Tải lại trang rồi thử lại.'],
  ])('%i %s shows its text', async (status, code, text) => {
    const calls = setup({
      usages: () => ({ items: rows, nextCursor: null }),
      write: () => problem(status, code),
    });
    await open('Hoàn 1 buổi');
    await userEvent.click((await dialog().findAllByRole('radio'))[0]!);
    fillReason('Lý do');
    await submit('Xác nhận hoàn');
    expect(await dialog().findByText(text)).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('shows the empty state when nothing can be reversed', async () => {
    setup({ usages: () => ({ items: [usage(3, { kind: 'manual_reversal' })], nextCursor: null }) });
    await open('Hoàn 1 buổi');
    expect(await dialog().findByText('Không có lượt nào để hoàn.')).toBeTruthy();
  });

  it('"Xem thêm lượt" sends the cursor and shows the new rows', async () => {
    const calls = setup({
      usages: (cursor) =>
        cursor === null
          ? { items: [usage(1)], nextCursor: 'c2' }
          : { items: [usage(2, { kind: 'manual_use' })], nextCursor: null },
    });
    await open('Hoàn 1 buổi');
    expect(await dialog().findAllByRole('radio')).toHaveLength(1);
    await userEvent.click(dialog().getByRole('button', { name: 'Xem thêm lượt' }));
    await waitFor(() => expect(dialog().getAllByRole('radio')).toHaveLength(2));
    const asked = calls.filter((c) => c.path.endsWith('/usages') && c.search.includes('cursor=c2'));
    expect(asked.length).toBeGreaterThan(0);
  });
});

describe('buttons', () => {
  const names = ['Trừ 1 buổi', 'Hoàn 1 buổi', 'Sửa', 'Hủy gói'];
  // A finished, expired or cancelled package is hidden by the default "Đang dùng" filter.
  const showAll = async () =>
    userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
  const shown = async () => {
    await screen.findByText('Gói 5 buổi');
    return names.filter((n) => screen.queryByRole('button', { name: n }));
  };

  it('shows none without customer.package', async () => {
    setup({ permissions: ['customer.view'] });
    expect(await shown()).toEqual([]);
  });

  it('shows all four on a live package with used sessions', async () => {
    setup();
    expect(await shown()).toEqual(names);
  });

  it('completed: no "Trừ 1 buổi"', async () => {
    setup({ packages: [pkg({ usedA: 2 })].map((p) => ({ ...p, displayStatus: 'completed' })) });
    await showAll();
    expect(await shown()).toEqual(['Hoàn 1 buổi', 'Sửa', 'Hủy gói']);
  });

  it('expired: no "Trừ 1 buổi"', async () => {
    setup({ packages: [pkg({ expiresOn: '2026-12-01' })] });
    await showAll();
    expect(await shown()).toEqual(['Hoàn 1 buổi', 'Sửa', 'Hủy gói']);
  });

  it('cancelled: none', async () => {
    setup({ packages: [pkg({ status: 'cancelled' })] });
    await showAll();
    expect(await shown()).toEqual([]);
  });

  it('no used session: no "Hoàn 1 buổi"', async () => {
    const fresh = pkg();
    setup({ packages: [{ ...fresh, usedSessions: 0 }] });
    expect(await shown()).toEqual(['Trừ 1 buổi', 'Sửa', 'Hủy gói']);
  });
});
