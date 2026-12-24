// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import { SERVICE_PACKAGE_IMPORT_ROW_ERRORS, type ServicePackageImportStatus } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import { ApiError } from '../lib/api/client';
import { groupPackageRowErrors, packageImportProblem } from '../lib/booking/package-import';
import { PORTAL_KEYS } from '../lib/portal/settings';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';
import { owner, pkgOf, services } from './helpers/package-catalog-setup';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));

const NativeRequest = Request;
const NativeURL = URL;
const createObjectURL = vi.fn(() => 'blob:package-template');
const revokeObjectURL = vi.fn();
const downloads: { href: string; download: string }[] = [];
beforeAll(polyfillDialog);
beforeEach(() => {
  window.history.replaceState(null, '', '#booking-setup-services');
  vi.stubGlobal('File', NodeFile);
  vi.stubGlobal(
    'Request',
    class extends NativeRequest {
      constructor(input: RequestInfo | URL, init?: RequestInit) {
        super(
          typeof input === 'string' ? new NativeURL(input, window.location.origin) : input,
          init,
        );
      }
    },
  );
  vi.stubGlobal(
    'URL',
    class extends NativeURL {
      static override createObjectURL = createObjectURL;
      static override revokeObjectURL = revokeObjectURL;
    },
  );
  createObjectURL.mockClear();
  revokeObjectURL.mockClear();
  downloads.length = 0;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloads.push({ href: this.href, download: this.download });
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const IMPORT_ID = uid(80);
const STATUS_PATH = `/service-packages/imports/${IMPORT_ID}`;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const preview = {
  id: IMPORT_ID,
  status: 'previewed',
  rowCount: 10,
  valid: 8,
  duplicate: 1,
  invalid: 1,
  errors: [
    { row: 3, code: 'service_not_found' },
    { row: 5, code: 'package_name_invalid' },
  ],
  fileExpiresAt: '2026-12-20T00:00:00Z',
};
const base: ServicePackageImportStatus = {
  id: IMPORT_ID,
  status: 'running',
  rowCount: 10,
  preview: { valid: 8, duplicate: 1, invalid: 1 },
  processedRows: 2,
  created: 0,
  updated: 0,
  invalid: 0,
  errors: [],
  failureCode: null,
  createdAt: '2026-12-18T00:00:00Z',
  confirmedAt: '2026-12-18T00:01:00Z',
  completedAt: null,
  fileExpiresAt: preview.fileExpiresAt,
};

function setup(over: (c: Call) => Response | undefined = () => undefined, client?: QueryClient) {
  const calls = mockApi((c: Call) => {
    const custom = over(c);
    if (custom) return custom;
    if (c.path === '/me') return json(owner);
    if (c.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (c.path === '/services') return json({ items: services });
    if (c.path === '/service-packages' && c.method === 'GET') return json({ items: [pkgOf(50)] });
    if (c.path === '/service-packages/imports/template')
      return new Response(new Uint8Array([80, 75, 3, 4]), { headers: { 'Content-Type': XLSX } });
    if (c.path === '/service-packages/imports' && c.method === 'POST') return json(preview, 201);
    if (c.path === `${STATUS_PATH}/confirm`) return json({ ...base, processedRows: 0 }, 202);
    if (c.path === STATUS_PATH) return json(base);
    return undefined;
  });
  renderScreen(<BookingSettingsPage />, client);
  return calls;
}
async function openDialog() {
  await screen.findByText('Gói 50');
  await userEvent.click(await screen.findByRole('button', { name: 'Nhập từ Excel' }));
  return screen.findByRole('dialog', { name: 'Nhập gói dịch vụ từ Excel' });
}
async function upload(dialog: HTMLElement, name = 'goi.XLSX', size = 6) {
  const file = new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });
  await userEvent.upload(
    within(dialog).getByLabelText('Chọn file .xlsx') as HTMLInputElement,
    file,
    { applyAccept: false },
  );
}
const importPosts = (calls: Call[]) =>
  calls.filter((c) => c.path === '/service-packages/imports' && c.method === 'POST');

describe('package import dialog', () => {
  it('downloads the template through the authenticated session', async () => {
    const calls = setup();
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tải file mẫu' }));
    await waitFor(() => expect(revokeObjectURL).toHaveBeenCalledWith('blob:package-template'));
    const got = calls.find((c) => c.path === '/service-packages/imports/template')!;
    expect(got.headers['authorization']).toBe('Bearer T');
    expect(downloads).toEqual([
      { href: 'blob:package-template', download: 'mau-nhap-goi-dich-vu.xlsx' },
    ]);
  });

  it.each([
    ['wrong extension', 'goi.xls', 6],
    ['empty', 'goi.xlsx', 0],
    ['too big', 'goi.xlsx', 5 * 1024 * 1024 + 1],
  ])('rejects %s without a request', async (_n, name, size) => {
    const calls = setup();
    const dialog = await openDialog();
    await upload(dialog, name, size);
    expect(await within(dialog).findByText(/File không đọc được/)).toBeTruthy();
    expect(importPosts(calls)).toHaveLength(0);
  });

  it('shows counts, grouped errors and row lines but no cell text', async () => {
    const calls = setup();
    const dialog = await openDialog();
    await upload(dialog);
    await within(dialog).findByRole('button', { name: 'Nhập 8 dòng hợp lệ' });
    expect(importPosts(calls)[0]!.headers['content-type']).toBe(XLSX);
    for (const [label, count] of [
      ['Hợp lệ', '8'],
      ['Trùng', '1'],
      ['Lỗi', '1'],
    ] as const)
      expect(
        within(dialog).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent,
      ).toBe(count);
    expect(within(dialog).getByText('Không tìm thấy dịch vụ: 1')).toBeTruthy();
    expect(within(dialog).getByText('Dòng 3: Không tìm thấy dịch vụ')).toBeTruthy();
    expect(within(dialog).getByText('Dòng 5: Tên gói không hợp lệ')).toBeTruthy();
  });

  it('keeps confirmation inert at valid 0', async () => {
    const calls = setup((c) =>
      c.path === '/service-packages/imports' && c.method === 'POST'
        ? json({ ...preview, valid: 0 }, 201)
        : undefined,
    );
    const dialog = await openDialog();
    await upload(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Nhập 0 dòng hợp lệ' });
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(confirm);
    expect(calls.some((c) => c.path.endsWith('/confirm'))).toBe(false);
  });

  it('confirms, polls running to completed, then refetches the catalog and portal view', async () => {
    let polls = 0;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = setup(
      (c) =>
        c.path === STATUS_PATH
          ? json(
              ++polls < 2
                ? base
                : {
                    ...base,
                    status: 'completed',
                    created: 3,
                    updated: 2,
                    invalid: 1,
                    errors: [{ row: 4, code: 'package_limit' }],
                  },
            )
          : undefined,
      client,
    );
    const invalidate = vi.spyOn(client, 'invalidateQueries');
    const dialog = await openDialog();
    await upload(dialog);
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Nhập 8 dòng hợp lệ' }),
    );
    await within(dialog).findByText('Đã xử lý 2/10 dòng');
    await within(dialog).findByText(
      'Đã tạo 3 gói, cập nhật 2 gói, 1 dòng lỗi.',
      {},
      { timeout: 6000 },
    );
    expect(within(dialog).getByText('Dòng 4: Đã đạt giới hạn số gói')).toBeTruthy();
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: PORTAL_KEYS.view }));
    expect(
      calls.filter((c) => c.path === '/service-packages' && c.method === 'GET').length,
    ).toBeGreaterThan(1);
  }, 15000);

  it.each([
    ['failed', 'Lần nhập này không hoàn tất. Hãy thử lại.'],
    ['expired', 'File đã hết hạn. Hãy chọn file và xem trước lại.'],
  ])('shows the %s terminal state', async (status, text) => {
    setup((c) => (c.path === STATUS_PATH ? json({ ...base, status }) : undefined));
    const dialog = await openDialog();
    await upload(dialog);
    await userEvent.click(
      await within(dialog).findByRole('button', { name: 'Nhập 8 dòng hợp lệ' }),
    );
    expect(await within(dialog).findByText(text)).toBeTruthy();
  });

  it.each([
    [422, 'IMPORT_FILE_INVALID', /File không đọc được/],
    [409, 'IMPORT_LIMIT', /Đã đạt giới hạn nhập hôm nay/],
    [409, 'IMPORT_EXPIRED', /File xem trước đã hết hạn/],
    [409, 'SERVICE_PACKAGE_NAME_TAKEN', /Tên một gói trong file đang được dùng/],
    [403, 'PERMISSION_DENIED', /Bạn không có quyền nhập gói dịch vụ/],
  ])('maps preview error %s %s', async (status, code, text) => {
    setup((c) =>
      c.path === '/service-packages/imports' && c.method === 'POST'
        ? problem(status, code)
        : undefined,
    );
    const dialog = await openDialog();
    await upload(dialog);
    expect(await within(dialog).findByText(text)).toBeTruthy();
  });
});

describe('package import models', () => {
  it('packageImportProblem maps package codes then falls back to the shared mapping', () => {
    const err = (status: number, code: string) => new ApiError(status, null, 'r', code as never);
    expect(packageImportProblem(err(409, 'SERVICE_PACKAGE_NAME_TAKEN'))).toBe('nameTaken');
    expect(packageImportProblem(err(409, 'VERSION_CONFLICT'))).toBe('conflict');
    expect(packageImportProblem(err(409, 'IMPORT_LIMIT'))).toBe('limit');
    expect(packageImportProblem(new Error('x'))).toBe('generic');
  });

  it('groupPackageRowErrors counts per code in the declared order', () => {
    const grouped = groupPackageRowErrors([
      { row: 2, code: 'package_skipped' },
      { row: 3, code: 'price_invalid' },
      { row: 4, code: 'package_skipped' },
    ]);
    expect(grouped).toEqual([
      { code: 'price_invalid', count: 1 },
      { code: 'package_skipped', count: 2 },
    ]);
    expect(SERVICE_PACKAGE_IMPORT_ROW_ERRORS.indexOf('price_invalid')).toBeLessThan(
      SERVICE_PACKAGE_IMPORT_ROW_ERRORS.indexOf('package_skipped'),
    );
  });
});
