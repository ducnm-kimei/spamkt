// @vitest-environment jsdom
// S25-07b; invariants 2, 8: the "Chọn gói mẫu" picker of the create-package dialog against a
// scripted API. The server copies the template snapshot; the web only fills the form.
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
const S1 = uid(31);
const S2 = uid(32);
const TA = uid(401);
const TB = uid(402);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const services = [
  { id: S1, name: 'Peel da', priceVnd: 300_000 },
  { id: S2, name: 'Tư vấn', priceVnd: null },
];
const templateA = {
  id: TA,
  name: 'Gói Peel 8 buổi',
  referencePriceVnd: 1_500_000,
  kind: 'sessions',
  validDays: null,
  items: [
    { serviceId: S1, serviceName: 'Peel da', sessionsIncluded: 5 },
    { serviceId: S2, serviceName: 'Tư vấn', sessionsIncluded: 3 },
  ],
};
const templateB = {
  id: TB,
  name: 'Gói Tư vấn',
  referencePriceVnd: null,
  kind: 'sessions',
  validDays: null,
  items: [{ serviceId: S2, serviceName: 'Tư vấn', sessionsIncluded: 2 }],
};

interface Options {
  permissions?: string[];
  templates?: unknown[];
  /** Status of the templates read when it fails; the default is 200 with `templates`. */
  templatesFail?: number;
  /** `undefined` answers 204, like the dialog harness of the older tests. */
  templatesEmpty204?: boolean;
  packages?: unknown[];
  write?: () => Response | Promise<Response>;
}
function setup(options: Options = {}) {
  const permissions = Object.fromEntries(
    (options.permissions ?? ['customer.view', 'customer.package']).map((p) => [p, ALL]),
  );
  const calls = mockApi((c) => {
    if (c.method === 'POST' || c.method === 'PATCH') return options.write?.() ?? json({}, 201);
    if (c.path === '/me') return json({ ...ownerMe, permissions });
    if (c.path === '/services') return json({ items: services });
    if (c.path === '/customer-package-templates') {
      if (options.templatesEmpty204) return undefined;
      if (options.templatesFail) return problem(options.templatesFail, 'FORBIDDEN');
      return json({ items: options.templates ?? [templateA, templateB] });
    }
    if (c.path === `/customers/${ID}/packages`)
      return json({ items: options.packages ?? [], nextCursor: null });
    return undefined;
  });
  renderScreen(<PackagesTab customerId={ID} onWalkIn={() => {}} />);
  return calls;
}
type Calls = ReturnType<typeof setup>;
const writes = (calls: Calls) => calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
const templateReads = (calls: Calls) =>
  calls.filter((c) => c.path === '/customer-package-templates');
const dialog = () => within(screen.getByRole('dialog'));
const fill = (label: string, value: string) =>
  fireEvent.change(dialog().getByLabelText(label), { target: { value } });
const input = (label: string) => dialog().getByLabelText(label) as HTMLInputElement;
const select = (label: string) => dialog().getByLabelText(label) as HTMLSelectElement;
const submit = () => userEvent.click(dialog().getByRole('button', { name: 'Tạo gói' }));
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));

async function openCreate() {
  await userEvent.click((await screen.findAllByRole('button', { name: 'Tạo gói' }))[0]!);
  await dialog().findByRole('option', { name: 'Peel da' });
}
async function openWithPicker(options: Options = {}) {
  const calls = setup(options);
  await openCreate();
  await dialog().findByRole('option', { name: templateA.name });
  return calls;
}
const pickTemplate = (id: string) => fill('Chọn gói mẫu', id);

describe('picker visibility', () => {
  it.each([
    ['403', { templatesFail: 403 }],
    ['an empty list', { templates: [] }],
    ['a 204', { templatesEmpty204: true }],
  ] as [string, Options][])(
    'offers only "Gói tuỳ chọn" on %s and manual create sends the old body',
    async (_n, options) => {
      const calls = setup(options);
      await openCreate();
      await waitFor(() => expect(templateReads(calls).length).toBeGreaterThan(0));
      await settle();
      const picker = select('Chọn gói mẫu');
      expect(Array.from(picker.options, (o) => o.textContent)).toEqual(['Gói tuỳ chọn']);
      expect(picker.value).toBe('');
      fill('Tiêu đề', 'Gói mới');
      fill('Dịch vụ dòng 1', S1);
      fill('Số buổi dòng 1', '4');
      await submit();
      await waitFor(() => expect(writes(calls)).toHaveLength(1));
      expect(writes(calls)[0]!.body).toEqual({
        title: 'Gói mới',
        branchId: null,
        expiresOn: null,
        referencePriceVnd: null,
        internalNote: null,
        items: [{ serviceId: S1, sessionsIncluded: 4 }],
      });
      expect('catalogPackageId' in (writes(calls)[0]!.body as object)).toBe(false);
    },
  );
});

describe('picking a template', () => {
  it('fills title, price and lines, locks the services and shows the notice', async () => {
    await openWithPicker();
    pickTemplate(TA);
    expect(input('Tiêu đề').value).toBe('Gói Peel 8 buổi');
    expect(input('Giá tham khảo (đ)').value).toBe('1500000');
    expect(select('Dịch vụ dòng 1').value).toBe(S1);
    expect(select('Dịch vụ dòng 2').value).toBe(S2);
    expect(input('Số buổi dòng 1').value).toBe('5');
    expect(input('Số buổi dòng 2').value).toBe('3');
    expect(select('Dịch vụ dòng 1').disabled).toBe(true);
    expect(select('Dịch vụ dòng 2').disabled).toBe(true);
    expect(dialog().queryByRole('button', { name: 'Thêm dịch vụ' })).toBeNull();
    expect(dialog().queryByRole('button', { name: 'Xóa dòng 1' })).toBeNull();
    expect(dialog().getByText(/Dịch vụ lấy từ gói mẫu, chỉ đổi được số buổi/)).toBeTruthy();
    expect(input('Số buổi dòng 1').disabled).toBe(false);
  });

  it('sends one POST with catalogPackageId and the edited sessions', async () => {
    const calls = await openWithPicker();
    pickTemplate(TA);
    fill('Số buổi dòng 1', '7');
    await submit();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.method).toBe('POST');
    expect(writes(calls)[0]!.path).toBe(`/customers/${ID}/packages`);
    expect(writes(calls)[0]!.body).toEqual({
      catalogPackageId: TA,
      title: 'Gói Peel 8 buổi',
      referencePriceVnd: 1_500_000,
      branchId: null,
      expiresOn: null,
      internalNote: null,
      items: [
        { serviceId: S1, sessionsIncluded: 7 },
        { serviceId: S2, sessionsIncluded: 3 },
      ],
    });
  });

  it('sends an edited title and price', async () => {
    const calls = await openWithPicker();
    pickTemplate(TA);
    fill('Tiêu đề', 'Gói riêng');
    fill('Giá tham khảo (đ)', '1200000');
    await submit();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({
      catalogPackageId: TA,
      title: 'Gói riêng',
      referencePriceVnd: 1_200_000,
    });
  });

  it('an emptied price is sent as null', async () => {
    const calls = await openWithPicker();
    pickTemplate(TA);
    fill('Giá tham khảo (đ)', '');
    await submit();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]!.body).toMatchObject({ catalogPackageId: TA, referencePriceVnd: null });
  });

  it('"Gói tuỳ chọn" returns to manual editing, keeps the values and drops the id', async () => {
    const calls = await openWithPicker();
    pickTemplate(TA);
    pickTemplate('');
    expect(select('Dịch vụ dòng 1').disabled).toBe(false);
    expect(select('Dịch vụ dòng 2').disabled).toBe(false);
    expect(dialog().getByRole('button', { name: 'Thêm dịch vụ' })).toBeTruthy();
    expect(dialog().getByRole('button', { name: 'Xóa dòng 1' })).toBeTruthy();
    expect(dialog().queryByText(/Dịch vụ lấy từ gói mẫu/)).toBeNull();
    expect(input('Tiêu đề').value).toBe('Gói Peel 8 buổi');
    expect(input('Giá tham khảo (đ)').value).toBe('1500000');
    await submit();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect('catalogPackageId' in (writes(calls)[0]!.body as object)).toBe(false);
    expect(writes(calls)[0]!.body).toMatchObject({
      title: 'Gói Peel 8 buổi',
      referencePriceVnd: 1_500_000,
      items: [
        { serviceId: S1, sessionsIncluded: 5 },
        { serviceId: S2, sessionsIncluded: 3 },
      ],
    });
  });

  it('picking another template replaces title, price and lines', async () => {
    await openWithPicker();
    pickTemplate(TA);
    fill('Số buổi dòng 1', '9');
    pickTemplate(TB);
    expect(input('Tiêu đề').value).toBe('Gói Tư vấn');
    expect(input('Giá tham khảo (đ)').value).toBe('');
    expect(select('Dịch vụ dòng 1').value).toBe(S2);
    expect(input('Số buổi dòng 1').value).toBe('2');
    expect(dialog().queryByLabelText('Dịch vụ dòng 2')).toBeNull();
  });
});

describe('with an order', () => {
  it('POSTs package-sales with catalogPackageId and the template price', async () => {
    const calls = await openWithPicker({
      permissions: ['customer.view', 'customer.package', 'customer.order'],
    });
    pickTemplate(TA);
    await submit();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    const [call] = writes(calls);
    expect(call!.path).toBe(`/customers/${ID}/package-sales`);
    expect(call!.body).toMatchObject({
      package: { catalogPackageId: TA, referencePriceVnd: 1_500_000 },
      sale: { unitPriceVnd: 1_500_000 },
    });
  });
});

describe('template sale price', () => {
  it('follows the reference price until edited', async () => {
    await openWithPicker({
      permissions: ['customer.view', 'customer.package', 'customer.order'],
    });
    pickTemplate(TA);
    fill('Giá tham khảo (đ)', '1800000');
    expect(input('Giá bán (đ)').value).toBe('1800000');
    fill('Giá bán (đ)', '1700000');
    fill('Giá tham khảo (đ)', '2000000');
    expect(input('Giá bán (đ)').value).toBe('1700000');
  });
});

describe('edit and permissions', () => {
  it('edit mode never shows the picker and does not request the templates', async () => {
    const pkg = {
      id: uid(300),
      title: 'Gói 10 buổi',
      branchId: null,
      branchName: null,
      expiresOn: null,
      referencePriceVnd: null,
      internalNote: null,
      status: 'active',
      cancelReason: null,
      version: 3,
      createdBy: uid(1),
      createdByName: 'Lan',
      createdAt: '2026-12-01T03:00:00.000Z',
      items: [
        {
          id: uid(101),
          serviceId: S1,
          serviceName: 'Peel da',
          sessionsIncluded: 10,
          used: 0,
          remaining: 10,
          priceVnd: null,
        },
      ],
      kind: 'sessions',
      validDays: null,
      totalSessions: 10,
      usedSessions: 0,
      remainingSessions: 10,
      nearEmpty: false,
      displayStatus: 'active',
    };
    const calls = setup({ packages: [pkg] });
    await userEvent.click(await screen.findByRole('button', { name: 'Sửa' }));
    await dialog().findByRole('option', { name: 'Peel da' });
    await settle();
    expect(dialog().queryByLabelText('Chọn gói mẫu')).toBeNull();
    expect(templateReads(calls)).toHaveLength(0);
  });

  it('customer.view only: no "Tạo gói" and no templates request', async () => {
    const calls = setup({ permissions: ['customer.view'] });
    await waitFor(() =>
      expect(calls.some((c) => c.path === `/customers/${ID}/packages`)).toBe(true),
    );
    await settle();
    expect(screen.queryByRole('button', { name: 'Tạo gói' })).toBeNull();
    expect(templateReads(calls)).toHaveLength(0);
  });
});

describe('server answers', () => {
  it('404 keeps the dialog open with the not-found text and one POST', async () => {
    const calls = await openWithPicker({ write: () => problem(404, 'NOT_FOUND') });
    pickTemplate(TA);
    await submit();
    expect(await dialog().findByText(/Không tìm thấy dữ liệu/)).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('422 PACKAGE_SERVICE_UNAVAILABLE shows its text', async () => {
    const calls = await openWithPicker({
      write: () => problem(422, 'PACKAGE_SERVICE_UNAVAILABLE'),
    });
    pickTemplate(TA);
    await submit();
    expect(await dialog().findByText(/dịch vụ không còn dùng được/)).toBeTruthy();
    expect(writes(calls)).toHaveLength(1);
  });

  it('two quick clicks on "Tạo gói" send one POST', async () => {
    let resolve!: (response: Response) => void;
    const calls = await openWithPicker({
      write: () => new Promise<Response>((r) => (resolve = r)),
    });
    pickTemplate(TA);
    await submit();
    await submit();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    await act(async () => resolve(json({}, 201)));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(writes(calls)).toHaveLength(1);
  });
});
