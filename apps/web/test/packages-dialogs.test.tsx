// @vitest-environment jsdom
// S13-02b; invariants 2, 8: create and edit dialogs of the "Liệu trình" tab against a scripted API.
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
const S1 = uid(31);
const S2 = uid(32);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const services = [
  { id: S1, name: 'Peel da', priceVnd: 300_000 },
  { id: S2, name: 'Tư vấn', priceVnd: null },
];

function pkg(over: { used?: number; status?: 'active' | 'cancelled' | 'expired' } = {}) {
  const used = over.used ?? 0;
  const status = over.status ?? 'active';
  const items = [
    {
      id: uid(101),
      serviceId: S1,
      serviceName: 'Peel da',
      sessionsIncluded: 10,
      used,
      remaining: 10 - used,
      priceVnd: null,
    },
  ];
  return {
    id: PKG,
    title: 'Gói 10 buổi',
    branchId: null,
    branchName: null,
    expiresOn: null,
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
      expiresOn: null,
      vnToday: '2026-12-17',
      items,
    }),
  };
}

interface Options {
  permissions?: string[];
  packages?: unknown[];
  write?: () => Response | Promise<Response>;
  templates?: unknown[];
}
function setup(options: Options = {}) {
  const permissions = Object.fromEntries(
    (options.permissions ?? ['customer.view', 'customer.package']).map((p) => [p, ALL]),
  );
  const calls = mockApi((c) => {
    if (c.method === 'POST' || c.method === 'PATCH') return options.write?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === '/services') return json({ items: services });
    if (c.path === '/customer-package-templates') return json({ items: options.templates ?? [] });
    if (c.path === `/customers/${ID}/packages`)
      return json({ items: options.packages ?? [], nextCursor: null });
    return undefined;
  });
  renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const writes = (calls: Calls) => calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
const dialog = () => within(screen.getByRole('dialog'));
const fill = (label: string, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const pick = (label: string, value: string) => fill(label, value);
const submit = (name: string) => userEvent.click(dialog().getByRole('button', { name }));

async function openCreate() {
  await userEvent.click((await screen.findAllByRole('button', { name: 'Tạo gói' }))[0]!);
  await dialog().findByRole('option', { name: 'Peel da' });
}
async function openEdit() {
  await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
  await dialog().findByRole('option', { name: 'Peel da' });
}
async function fillValid() {
  fill('Tiêu đề', 'Gói mới');
  pick('Dịch vụ dòng 1', S1);
  fill('Số buổi dòng 1', '4');
  await userEvent.click(dialog().getByRole('button', { name: 'Thêm dịch vụ' }));
  pick('Dịch vụ dòng 2', S2);
  fill('Số buổi dòng 2', '6');
}

describe('create', () => {
  it('refuses an empty, duplicate or zero-session form without a POST', async () => {
    const calls = setup();
    await openCreate();
    await submit('Tạo gói');
    expect(await dialog().findByText(/Kiểm tra tiêu đề/)).toBeTruthy();
    fill('Tiêu đề', 'Gói');
    pick('Dịch vụ dòng 1', S1);
    fill('Số buổi dòng 1', '0');
    await submit('Tạo gói');
    await userEvent.click(dialog().getByRole('button', { name: 'Thêm dịch vụ' }));
    pick('Dịch vụ dòng 2', S1);
    fill('Số buổi dòng 1', '2');
    fill('Số buổi dòng 2', '2');
    await submit('Tạo gói');
    expect(writes(calls)).toHaveLength(0);
    expect(dialog().getByText(/Kiểm tra tiêu đề/)).toBeTruthy();
  });

  it('hides "Thêm dịch vụ" at ten lines and asks the catalog without includeArchived', async () => {
    const calls = setup();
    await openCreate();
    for (let i = 0; i < 9; i += 1) {
      await userEvent.click(dialog().getByRole('button', { name: 'Thêm dịch vụ' }));
    }
    expect(dialog().queryByRole('button', { name: 'Thêm dịch vụ' })).toBeNull();
    const asked = calls.filter((c) => c.path === '/services');
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((c) => !c.search.includes('includeArchived'))).toBe(true);
  });

  it('sends one POST with the exact body, toasts and refetches the list', async () => {
    const calls = setup();
    await openCreate();
    await fillValid();
    const reads = () => calls.filter((c) => c.path === `/customers/${ID}/packages`).length;
    const before = reads();
    await submit('Tạo gói');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]!.body).toEqual({
      title: 'Gói mới',
      branchId: null,
      expiresOn: null,
      referencePriceVnd: null,
      internalNote: null,
      items: [
        { serviceId: S1, sessionsIncluded: 4 },
        { serviceId: S2, sessionsIncluded: 6 },
      ],
    });
    expect(await screen.findByText('Đã tạo gói')).toBeTruthy();
    await waitFor(() => expect(reads()).toBeGreaterThan(before));
  });

  it('a double click while the POST is pending sends one POST', async () => {
    let resolve!: (response: Response) => void;
    const calls = setup({ write: () => new Promise<Response>((r) => (resolve = r)) });
    await openCreate();
    await fillValid();
    await submit('Tạo gói');
    await submit('Tạo gói');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await act(async () => resolve(json({}, 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
  });

  it.each([
    [400, 'x', /hạn dùng không trước hôm nay/],
    [422, 'PACKAGE_SERVICE_UNAVAILABLE', /dịch vụ không còn dùng được/],
    [422, 'BRANCH_UNAVAILABLE', /Cơ sở này không dùng được/],
    [500, 'x', /Chưa rõ đã lưu hay chưa/],
  ])('%i %s shows its text, stays open, no retry', async (status, code, text) => {
    const calls = setup({ write: () => problem(status, code) });
    await openCreate();
    await fillValid();
    await submit('Tạo gói');
    expect(await dialog().findByText(text)).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('package kind (S31-05b)', () => {
  const timeTemplate = {
    id: uid(151),
    name: 'Gói tháng',
    referencePriceVnd: null,
    kind: 'time',
    validDays: 30,
    items: [{ serviceId: S1, serviceName: 'Peel da', sessionsIncluded: null }],
  };
  const fillTime = () => {
    fill('Tiêu đề', 'Gói tháng riêng');
    pick('Loại gói', 'time');
    pick('Dịch vụ dòng 1', S1);
    fill('Số ngày hiệu lực', '30');
  };

  it('creates a custom time package', async () => {
    const calls = setup();
    await openCreate();
    fillTime();
    expect((dialog().getByLabelText('Số buổi dòng 1') as HTMLInputElement).disabled).toBe(true);
    await submit('Tạo gói');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({
      kind: 'time',
      validDays: 30,
      expiresOn: null,
      items: [{ serviceId: S1, sessionsIncluded: null }],
    });
  });

  it('locks the kind of a time template and sends no kind or validity', async () => {
    const calls = setup({ templates: [timeTemplate] });
    await openCreate();
    await dialog().findByRole('option', { name: 'Gói tháng' });
    pick('Chọn gói mẫu', timeTemplate.id);
    const kind = dialog().getByLabelText('Loại gói') as HTMLSelectElement;
    expect(kind.disabled).toBe(true);
    expect(kind.value).toBe('time');
    const days = dialog().getByLabelText('Số ngày hiệu lực') as HTMLInputElement;
    expect(days.disabled).toBe(true);
    expect(days.value).toBe('30');
    await submit('Tạo gói');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).not.toHaveProperty('kind');
    expect(writes(calls)[0]!.body).not.toHaveProperty('validDays');
  });

  it('sends no kind or validity after switching back to sessions', async () => {
    const calls = setup();
    await openCreate();
    fillTime();
    pick('Loại gói', 'sessions');
    fill('Số buổi dòng 1', '4');
    await submit('Tạo gói');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).not.toHaveProperty('kind');
    expect(writes(calls)[0]!.body).not.toHaveProperty('validDays');
  });

  it('locks expiry and lines of an expired package, the title stays editable', async () => {
    const calls = setup({ packages: [pkg({ status: 'expired' })] });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    await openEdit();
    for (const label of ['Hạn dùng', 'Dịch vụ dòng 1', 'Số buổi dòng 1'])
      expect((dialog().getByLabelText(label) as HTMLInputElement).disabled).toBe(true);
    fill('Tiêu đề', 'Tên mới');
    await submit('Lưu thay đổi');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({ version: 3, title: 'Tên mới' });
  });
});

describe('edit', () => {
  it('sends only the changed title and the version', async () => {
    const calls = setup({ packages: [pkg()] });
    await openEdit();
    fill('Tiêu đề', 'Tên mới');
    await submit('Lưu thay đổi');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const [call] = writes(calls);
    expect(call!.method).toBe('PATCH');
    expect(call!.path).toBe(`/customers/${ID}/packages/${PKG}`);
    expect(call!.body).toEqual({ version: 3, title: 'Tên mới' });
    expect(await screen.findByText('Đã lưu gói')).toBeTruthy();
  });

  it('locks the lines once a session was used', async () => {
    const calls = setup({ packages: [pkg({ used: 2 })] });
    await openEdit();
    expect((dialog().getByLabelText('Dịch vụ dòng 1') as HTMLSelectElement).disabled).toBe(true);
    expect((dialog().getByLabelText('Số buổi dòng 1') as HTMLInputElement).disabled).toBe(true);
    expect(dialog().queryByRole('button', { name: 'Thêm dịch vụ' })).toBeNull();
    expect(dialog().queryByRole('button', { name: /Xóa dòng/ })).toBeNull();
    fill('Ghi chú nội bộ', 'Ghi');
    await submit('Lưu thay đổi');
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toEqual({ version: 3, internalNote: 'Ghi' });
  });

  it.each([
    [409, 'PACKAGE_IN_USE', /Gói đã có lượt dùng/],
    [409, 'VERSION_CONFLICT', /vừa được sửa ở nơi khác/],
    [404, 'NOT_FOUND', /Không tìm thấy dữ liệu/],
  ])('%i %s shows its text and stays open', async (status, code, text) => {
    setup({ packages: [pkg()], write: () => problem(status, code) });
    await openEdit();
    fill('Tiêu đề', 'Tên mới');
    await submit('Lưu thay đổi');
    expect(await dialog().findByText(text)).toBeTruthy();
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('with no change sends nothing', async () => {
    const calls = setup({ packages: [pkg()] });
    await openEdit();
    await submit('Lưu thay đổi');
    expect(await dialog().findByText(/Kiểm tra tiêu đề/)).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });
});

describe('permissions', () => {
  it('customer.view only: no "Tạo gói" and no "Sửa"', async () => {
    setup({ permissions: ['customer.view'], packages: [pkg()] });
    await screen.findByText('Gói 10 buổi');
    expect(screen.queryByRole('button', { name: 'Tạo gói' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sửa' })).toBeNull();
  });

  it('a cancelled package has no "Sửa"', async () => {
    setup({ packages: [pkg({ status: 'cancelled' })] });
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả' }));
    await screen.findByText('Gói 10 buổi');
    expect(screen.getAllByRole('button', { name: 'Tạo gói' }).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Sửa' })).toBeNull();
  });
});
