// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { brandColors } from '../lib/generated/brand-colors';
import {
  foldVi,
  nationalPhone,
  PORTAL_KEYS,
  ZALO_URL,
  type PortalView,
} from '../lib/portal/settings';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

describe('nationalPhone', () => {
  it.each([
    { input: '+842812345678', expected: '02812345678' },
    { input: '+842412345678', expected: '02412345678' },
    { input: '+84901234567', expected: '0901234567' },
    { input: '+84351234567', expected: '0351234567' },
    { input: null, expected: '' },
    { input: '', expected: '' },
  ])('converts $input to $expected', ({ input, expected }) => {
    expect(nationalPhone(input)).toBe(expected);
  });
});

describe('foldVi', () => {
  it.each([
    { input: 'Trị nám Melasma', expected: 'tri nam melasma' },
    { input: 'ĐẶC ĐIỂM đậm', expected: 'dac diem dam' },
    { input: 'àáảãạ ăằắẳẵặ âầấẩẫậ', expected: 'aaaaa aaaaaa aaaaaa' },
    { input: 'èéẻẽẹ êềếểễệ', expected: 'eeeee eeeeee' },
    { input: 'ìíỉĩị òóỏõọ ôồốổỗộ ơờớởỡợ', expected: 'iiiii ooooo oooooo oooooo' },
    { input: 'ùúủũụ ưừứửữự ỳýỷỹỵ', expected: 'uuuuu uuuuuu yyyyy' },
    { input: 'TRI NAM HIFU', expected: 'tri nam hifu' },
    { input: '', expected: '' },
  ])('folds "$input" to "$expected"', ({ input, expected }) => {
    expect(foldVi(input)).toBe(expected);
  });
});

describe('ZALO_URL', () => {
  it.each([
    { input: 'https://zalo.me/123', expected: true },
    { input: 'https://zalo.me/spa-name', expected: true },
    { input: 'http://zalo.me/123', expected: false },
    { input: 'https://evil.com/123', expected: false },
    { input: 'https://zalo.me.evil.com/123', expected: false },
    { input: 'https://notzalo.me/123', expected: false },
    { input: 'https://zalo.me', expected: false },
    { input: 'https://zalo.me/', expected: false },
    { input: '', expected: false },
    { input: 'https://zalo.me/ ', expected: false },
    { input: 'https://zalo.me/spa name', expected: false },
    { input: ' https://zalo.me/123', expected: false },
    { input: 'https://zalo.me/123 ', expected: false },
    { input: 'https://zalo.me/spa\tname', expected: false },
    { input: 'https://zalo.me/spa\nname', expected: false },
    { input: 'https://zalo.me/spa\n', expected: false },
  ])('validates "$input" as $expected', ({ input, expected }) => {
    expect(ZALO_URL.test(input)).toBe(expected);
  });
});

const branch = {
  branchId: uid(2),
  name: 'Cơ sở Q1',
  publicPhoneE164: null,
  published: false,
  sortOrder: 0,
  version: 2,
  zaloUrl: null,
};
const service = {
  serviceId: uid(10),
  name: 'Trị nám Melasma',
  category: 'Điều trị',
  publicDescription: null,
  published: false,
  sortOrder: 0,
  version: 5,
};
const view: PortalView = {
  settings: {
    version: 3,
    enabled: false,
    displayName: 'Spa',
    intro: null,
    primaryColor: brandColors.light.brand,
    showPrices: false,
    visitReminderText: null,
    senderChannelAccountId: null,
    consentTextVersion: null,
    termsVersion: null,
    clinicalDefaultPhotosVisible: true,
    clinicalDefaultNotesVisible: false,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [branch],
  services: [service],
  packages: [],
  products: [],
  warnings: [],
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(
  options: {
    manager?: boolean;
    phone?: string | null;
    auxiliaryError?: boolean;
    failure?: [number, string];
    failures?: [number, string][];
    initial?: PortalView;
    empty?: boolean;
    refreshed?: PortalView;
    refresh?: Promise<Response>;
  } = {},
) {
  polyfillDialog();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let current: PortalView = options.empty
    ? { ...view, branches: [], services: [] }
    : structuredClone(options.initial ?? view);
  let failed = false;
  const calls = mockApi((c: Call) => {
    if (c.path === '/me')
      return json({
        ...(options.manager ? managerMe : ownerMe),
        permissions: {
          'portal.settings': {
            all: !options.manager,
            branchIds: [uid(2)],
            assigned: false,
            own: false,
          },
        },
      });
    if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
    if (c.path === '/branches')
      return options.auxiliaryError
        ? problem(403, 'PERMISSION_DENIED')
        : json({
            items: [
              { id: uid(2), phone: options.phone === undefined ? '+842812345678' : options.phone },
            ],
            nextCursor: null,
          });
    if (c.path === '/services')
      return options.auxiliaryError
        ? problem(403, 'PERMISSION_DENIED')
        : json({ items: [{ id: uid(10), description: 'Mô tả nội bộ' }] });
    if (c.method === 'PUT') {
      const failure = options.failures?.shift() ?? options.failure;
      if (failure) {
        failed = true;
        return problem(...failure);
      }
      if (c.path.includes('/branches/'))
        current = {
          ...current,
          branches: [
            {
              ...branch,
              ...c.body,
              publicPhoneE164: c.body.publicPhone ? '+842812345678' : null,
              version: 3,
            },
          ],
        } as PortalView;
      if (c.path.includes('/services/'))
        current = { ...current, services: [{ ...service, ...c.body, version: 6 }] } as PortalView;
      return json(current);
    }
    if (c.path === '/portal-settings')
      return failed && options.refresh
        ? options.refresh
        : json(failed && options.refreshed ? options.refreshed : current);
    return undefined;
  });
  renderScreen(<PortalSettingsPage />, client);
  return { calls, client };
}
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
async function branchRow() {
  return screen.findByRole('group', { name: 'Cơ sở Q1' });
}
async function serviceRow() {
  return screen.findByRole('group', { name: 'Trị nám Melasma' });
}

describe('portal publication', () => {
  it('uses only server-scoped branch rows and makes services read-only outside all scope', async () => {
    setup({ manager: true });
    const branches = await screen.findByRole('region', { name: 'Cơ sở công khai' });
    expect(within(branches).getAllByRole('listitem')).toHaveLength(1);
    expect(within(branches).queryByText('Cơ sở Q3')).toBeNull();
    const row = await serviceRow();
    expect(within(row).queryByRole('checkbox')).toBeNull();
    expect(within(row).queryByRole('spinbutton')).toBeNull();
    expect(within(row).queryByRole('button')).toBeNull();
    expect(
      within(screen.getByRole('region', { name: 'Dịch vụ công khai' })).queryByRole('searchbox'),
    ).toBeNull();
  });

  it('saves a versioned branch row and replaces the whole cached view', async () => {
    const { calls, client } = setup();
    const row = within(await branchRow());
    fireEvent.click(row.getByRole('checkbox'));
    fireEvent.click(await row.findByRole('button', { name: 'Dùng SĐT cơ sở' }));
    expect((row.getByLabelText('SĐT công khai') as HTMLInputElement).value).toBe('02812345678');
    fireEvent.change(row.getByLabelText('Link Zalo'), { target: { value: 'https://zalo.me/123' } });
    fireEvent.change(row.getByLabelText('Thứ tự'), { target: { value: '1' } });
    fireEvent.click(row.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu cơ sở');
    expect(puts(calls)[0]).toMatchObject({
      path: `/portal-settings/branches/${uid(2)}`,
      body: {
        version: 2,
        published: true,
        publicPhone: '02812345678',
        zaloUrl: 'https://zalo.me/123',
        sortOrder: 1,
      },
    });
    expect(client.getQueryData<PortalView>(PORTAL_KEYS.view)?.branches[0]?.version).toBe(3);
    expect(
      (within(await branchRow()).getByRole('button', { name: 'Lưu' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it.each([{ phone: null }, { auxiliaryError: true }])(
    'hides unavailable auxiliary phones (%j)',
    async (options) => {
      const { calls } = setup(options);
      await waitFor(() => expect(calls.some((c) => c.path === '/branches')).toBe(true));
      const row = within(await branchRow());
      expect(row.queryByRole('button', { name: 'Dùng SĐT cơ sở' })).toBeNull();
      fireEvent.click(row.getByRole('checkbox'));
      fireEvent.click(row.getByRole('button', { name: 'Lưu' }));
      await waitFor(() => expect(puts(calls)[0]?.body.publicPhone).toBeNull());
    },
  );

  it.each([
    'http://zalo.me/x',
    'https://evil.com',
    'https://zalo.me/',
    `https://zalo.me/${'x'.repeat(200)}`,
  ])('rejects Zalo URL %s locally', async (url) => {
    const { calls } = setup();
    const row = within(await branchRow());
    fireEvent.change(row.getByLabelText('Link Zalo'), { target: { value: url } });
    expect(row.getByText('Nhập link HTTPS zalo.me hợp lệ, tối đa 200 ký tự.')).toBeTruthy();
    expect((row.getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(true);
    expect(puts(calls)).toHaveLength(0);
  });

  it.each(['-1', '1.5', '10000', ''])(
    'rejects invalid ordering %s on both row kinds',
    async (order) => {
      const { calls } = setup();
      for (const group of [await branchRow(), await serviceRow()]) {
        const row = within(group);
        fireEvent.change(row.getByLabelText('Thứ tự'), { target: { value: order } });
        expect((row.getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(true);
      }
      expect(puts(calls)).toHaveLength(0);
    },
  );

  it.each([
    [409, 'VERSION_CONFLICT', 'Cài đặt vừa được người khác đổi, tải lại'],
    [404, 'NOT_FOUND', 'Cơ sở không còn'],
    [422, 'INVALID_PHONE', 'SĐT công khai không hợp lệ.'],
  ] as const)('shows row-local errors for %s', async (status, code, message) => {
    const { calls } = setup({ failure: [status, code] });
    const row = within(await branchRow());
    fireEvent.click(row.getByRole('checkbox'));
    fireEvent.click(row.getByRole('button', { name: 'Lưu' }));
    await row.findByText(message);
    if (status !== 422)
      await waitFor(() =>
        expect(calls.filter((c) => c.path === '/portal-settings').length).toBeGreaterThan(1),
      );
    if (status === 422)
      expect(row.getByLabelText('SĐT công khai').getAttribute('aria-invalid')).toBe('true');
    expect(within(await serviceRow()).queryByText(message)).toBeNull();
  });

  it('reloads a conflicting row before the next save uses its current version', async () => {
    setup({
      failure: [409, 'VERSION_CONFLICT'],
      refreshed: { ...view, branches: [{ ...branch, version: 8, sortOrder: 4 }] },
    });
    const row = within(await branchRow());
    fireEvent.click(row.getByRole('checkbox'));
    fireEvent.click(row.getByRole('button', { name: 'Lưu' }));
    await row.findByText('Cài đặt vừa được người khác đổi, tải lại');
    await waitFor(() => expect((row.getByLabelText('Thứ tự') as HTMLInputElement).value).toBe('4'));
    expect((row.getByRole('button', { name: 'Lưu' }) as HTMLButtonElement).disabled).toBe(true);
  });

  it('reviews internal description before first publication and saves the edited text', async () => {
    const { calls } = setup();
    const row = within(await serviceRow());
    await waitFor(() => expect(calls.some((c) => c.path === '/services')).toBe(true));
    fireEvent.click(row.getByRole('checkbox'));
    const dialog = within(await screen.findByRole('dialog', { name: 'Mô tả công khai' }));
    const text = dialog.getByLabelText('Mô tả công khai') as HTMLTextAreaElement;
    expect(text.value).toBe('Mô tả nội bộ');
    expect(text.maxLength).toBe(1000);
    expect(puts(calls)).toHaveLength(0);
    fireEvent.change(text, { target: { value: 'Khách xem nội dung này' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Lưu và công khai' }));
    await screen.findByText('Đã lưu dịch vụ');
    expect(puts(calls)[0]).toMatchObject({
      path: `/portal-settings/services/${uid(10)}`,
      body: {
        version: 5,
        published: true,
        publicDescription: 'Khách xem nội dung này',
        sortOrder: 0,
      },
    });
  });

  it.each(['cancel', 'escape'] as const)(
    'cancels first publication with %s and returns focus',
    async (action) => {
      const { calls } = setup();
      const row = within(await serviceRow());
      const trigger = row.getByRole('checkbox');
      trigger.focus();
      fireEvent.click(trigger);
      const dialog = await screen.findByRole('dialog', { name: 'Mô tả công khai' });
      if (action === 'cancel') fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
      else {
        fireEvent(dialog, new Event('cancel'));
        (dialog as HTMLDialogElement).close();
      }
      await waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
      expect((trigger as HTMLInputElement).checked).toBe(false);
      expect(document.activeElement).toBe(trigger);
      expect(puts(calls)).toHaveLength(0);
    },
  );

  it('falls back to an empty description when auxiliary services are forbidden', async () => {
    const { calls } = setup({ auxiliaryError: true });
    await waitFor(() => expect(calls.some((c) => c.path === '/services')).toBe(true));
    fireEvent.click(within(await serviceRow()).getByRole('checkbox'));
    const dialog = within(await screen.findByRole('dialog'));
    expect((dialog.getByLabelText('Mô tả công khai') as HTMLTextAreaElement).value).toBe('');
    fireEvent.click(dialog.getByRole('button', { name: 'Lưu và công khai' }));
    await screen.findByText('Đã lưu dịch vụ');
  });

  it('searches service names without Vietnamese accents or case', async () => {
    polyfillDialog();
    mockApi((c) =>
      c.path === '/me'
        ? json({ ...ownerMe, permissions: { 'portal.settings': { all: true } } })
        : c.path === '/portal-settings'
          ? json({ ...view, services: [service, { ...service, serviceId: uid(11), name: 'HIFU' }] })
          : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    await screen.findByRole('group', { name: 'HIFU' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Tìm dịch vụ' }), {
      target: { value: 'TRI NAM' },
    });
    expect(screen.getByRole('group', { name: 'Trị nám Melasma' })).toBeTruthy();
    expect(screen.queryByRole('group', { name: 'HIFU' })).toBeNull();
  });

  it('renders empty publication sections', async () => {
    setup({ empty: true });
    await screen.findByText('Chưa có cơ sở để công khai.');
    expect(screen.getByText('Chưa có dịch vụ để công khai.')).toBeTruthy();
  });

  it.each([0, 9999])('accepts integer order boundary %s for either row kind', async (order) => {
    const { calls } = setup();
    const branchFields = within(await branchRow());
    fireEvent.change(branchFields.getByLabelText('Thứ tự'), { target: { value: String(order) } });
    fireEvent.click(branchFields.getByRole('checkbox'));
    fireEvent.click(branchFields.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu cơ sở');
    const serviceFields = within(await serviceRow());
    fireEvent.change(serviceFields.getByLabelText('Thứ tự'), { target: { value: String(order) } });
    fireEvent.click(serviceFields.getByRole('checkbox'));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Mô tả công khai'), {
      target: { value: 'Mô tả đã duyệt' },
    });
    fireEvent.click(dialog.getByRole('button', { name: 'Lưu và công khai' }));
    await screen.findByText('Đã lưu dịch vụ');
    expect(puts(calls).map((c) => c.body.sortOrder)).toEqual([order, order]);
    expect(puts(calls)[1]?.body).toEqual({
      version: 5,
      published: true,
      publicDescription: 'Mô tả đã duyệt',
      sortOrder: order,
    });
  });

  it.each([409, 404])('keeps rows pending until the %s refresh finishes', async (status) => {
    let release!: (value: Response) => void;
    const refresh = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { calls } = setup({
      failure: [status, status === 409 ? 'VERSION_CONFLICT' : 'NOT_FOUND'],
      refresh,
    });
    const row = await branchRow();
    fireEvent.click(within(row).getByRole('checkbox'));
    fireEvent.click(within(row).getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/portal-settings').length).toBeGreaterThan(1),
    );
    expect((row.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(true);
    release(json({ ...view, branches: status === 404 ? [] : [{ ...branch, version: 8 }] }));
    await screen.findByText(
      status === 404 ? 'Cơ sở không còn' : 'Cài đặt vừa được người khác đổi, tải lại',
    );
    if (status === 404) expect(screen.queryByRole('group', { name: 'Cơ sở Q1' })).toBeNull();
    else expect((row.querySelector('fieldset') as HTMLFieldSetElement).disabled).toBe(false);
  });

  it.each([409, 404])(
    'refreshes service failures %s and preserves the dialog error',
    async (status) => {
      const { calls } = setup({
        failure: [status, status === 409 ? 'VERSION_CONFLICT' : 'NOT_FOUND'],
      });
      fireEvent.click(within(await serviceRow()).getByRole('button', { name: 'Sửa' }));
      const dialog = within(await screen.findByRole('dialog'));
      fireEvent.change(dialog.getByLabelText('Mô tả công khai'), {
        target: { value: 'Nội dung mới' },
      });
      fireEvent.click(dialog.getByRole('button', { name: 'Lưu' }));
      await dialog.findByText(
        status === 404 ? 'Dịch vụ không còn' : 'Cài đặt vừa được người khác đổi, tải lại',
      );
      expect(calls.filter((c) => c.path === '/portal-settings').length).toBeGreaterThan(1);
    },
  );

  it('keeps the typed first-publication text after a conflict reload', async () => {
    const { calls } = setup({
      failure: [409, 'VERSION_CONFLICT'],
      refreshed: { ...view, services: [{ ...service, version: 7 }] },
    });
    fireEvent.click(within(await serviceRow()).getByRole('checkbox'));
    const dialog = within(await screen.findByRole('dialog'));
    const text = dialog.getByLabelText('Mô tả công khai') as HTMLTextAreaElement;
    fireEvent.change(text, { target: { value: 'Nội dung khách xem' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Lưu và công khai' }));
    await dialog.findByText('Cài đặt vừa được người khác đổi, tải lại');
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/portal-settings').length).toBeGreaterThan(1),
    );
    await waitFor(() => expect(text.disabled).toBe(false));
    expect(text.value).toBe('Nội dung khách xem');
    fireEvent.click(dialog.getByRole('button', { name: 'Lưu và công khai' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(2));
    expect(puts(calls)[1]?.body).toMatchObject({
      version: 7,
      published: true,
      publicDescription: 'Nội dung khách xem',
    });
  });

  it('edits the description without sending the unsaved row draft', async () => {
    const { calls } = setup({
      initial: { ...view, services: [{ ...service, publicDescription: 'Cũ' }] },
    });
    const row = within(await serviceRow());
    fireEvent.click(row.getByRole('checkbox'));
    fireEvent.change(row.getByLabelText('Thứ tự'), { target: { value: '-1' } });
    fireEvent.click(row.getByRole('button', { name: 'Sửa' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.change(dialog.getByLabelText('Mô tả công khai'), { target: { value: 'Mới' } });
    fireEvent.click(dialog.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu dịch vụ');
    expect(puts(calls)[0]?.body).toEqual({
      version: 5,
      published: false,
      publicDescription: 'Mới',
      sortOrder: 0,
    });
  });

  it('keeps an unsaved service draft when another row is saved', async () => {
    setup();
    const services = within(await serviceRow());
    fireEvent.change(services.getByLabelText('Thứ tự'), { target: { value: '3' } });
    const branches = within(await branchRow());
    fireEvent.click(branches.getByRole('checkbox'));
    fireEvent.click(branches.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Đã lưu cơ sở');
    expect((within(await serviceRow()).getByLabelText('Thứ tự') as HTMLInputElement).value).toBe(
      '3',
    );
  });

  it('keeps typed values when the save after a conflict fails validation', async () => {
    const { calls } = setup({
      failures: [
        [409, 'VERSION_CONFLICT'],
        [422, 'INVALID_PHONE'],
      ],
      refreshed: { ...view, branches: [{ ...branch, version: 8 }] },
    });
    const row = within(await branchRow());
    fireEvent.click(row.getByRole('checkbox'));
    fireEvent.click(row.getByRole('button', { name: 'Lưu' }));
    await row.findByText('Cài đặt vừa được người khác đổi, tải lại');
    await waitFor(() =>
      expect((row.getByRole('checkbox') as HTMLInputElement).checked).toBe(false),
    );
    await waitFor(() =>
      expect((row.getByLabelText('SĐT công khai') as HTMLInputElement).disabled).toBe(false),
    );
    fireEvent.change(row.getByLabelText('SĐT công khai'), { target: { value: '0123' } });
    fireEvent.click(row.getByRole('button', { name: 'Lưu' }));
    await row.findByText('SĐT công khai không hợp lệ.');
    expect(puts(calls)[1]?.body).toMatchObject({ version: 8, publicPhone: '0123' });
    expect((row.getByLabelText('SĐT công khai') as HTMLInputElement).value).toBe('0123');
  });
});
