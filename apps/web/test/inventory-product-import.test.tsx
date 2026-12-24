// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import {
  CUSTOMER_IMPORT_ERROR_CODES,
  PRODUCT_IMPORT_ERROR_CODES,
  PRODUCT_IMPORT_ROW_ERRORS,
} from '@spamkt/shared';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/kho/san-pham/page';
import { ApiError } from '../lib/api/client';
import type { Me } from '../lib/auth/use-me';
import { messages } from '../lib/i18n';
import {
  groupProductRowErrors,
  productImportProblem,
  type ProductImportProblem,
} from '../lib/inventory/product-import';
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

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/san-pham' }));

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));

const NativeRequest = Request;
const NativeURL = URL;
const createObjectURL = vi.fn(() => 'blob:product-import-template');
const revokeObjectURL = vi.fn();
const downloads: { href: string; download: string }[] = [];
beforeAll(polyfillDialog);
beforeEach(() => {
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
});

const err = (status: number, code: string) => new ApiError(status, null, 'r', code as never);

describe('productImportProblem', () => {
  it('maps the two confirm conflicts of the product import', () => {
    expect(productImportProblem(err(409, PRODUCT_IMPORT_ERROR_CODES.IMPORT_ALREADY_APPLIED))).toBe(
      'alreadyApplied',
    );
    expect(productImportProblem(err(409, PRODUCT_IMPORT_ERROR_CODES.IMPORT_NOTHING_TO_APPLY))).toBe(
      'nothingToApply',
    );
  });

  it('delegates the shared file, limit, expiry and in-progress codes', () => {
    expect(productImportProblem(err(422, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_FILE_INVALID))).toBe(
      'fileInvalid',
    );
    expect(productImportProblem(err(409, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_LIMIT))).toBe('limit');
    expect(productImportProblem(err(409, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_EXPIRED))).toBe(
      'expired',
    );
    expect(productImportProblem(err(409, CUSTOMER_IMPORT_ERROR_CODES.IMPORT_IN_PROGRESS))).toBe(
      'inProgress',
    );
  });

  it('falls back by status and to generic', () => {
    expect(productImportProblem(err(403, 'PERMISSION_DENIED'))).toBe('forbidden');
    expect(productImportProblem(err(404, 'NOT_FOUND'))).toBe('forbidden');
    expect(productImportProblem(new Error('offline'))).toBe('generic');
    expect(productImportProblem(err(409, 'LOT_COST_MISMATCH'))).toBe('generic');
  });
});

describe('groupProductRowErrors', () => {
  it('counts per code in the declared order', () => {
    const grouped = groupProductRowErrors([
      { row: 3, code: 'code_invalid' },
      { row: 5, code: 'code_invalid' },
      { row: 7, code: 'lot_invalid' },
    ]);
    expect(grouped).toEqual([
      { code: 'code_invalid', count: 2 },
      { code: 'lot_invalid', count: 1 },
    ]);
    expect(PRODUCT_IMPORT_ROW_ERRORS.indexOf('code_invalid')).toBeLessThan(
      PRODUCT_IMPORT_ROW_ERRORS.indexOf('lot_invalid'),
    );
  });

  it('returns no groups without row errors', () => {
    expect(groupProductRowErrors([])).toEqual([]);
  });
});

describe('product import messages', () => {
  it('covers all 19 row error codes', () => {
    const rowError = messages.inventory.products.import.rowError;
    expect(PRODUCT_IMPORT_ROW_ERRORS).toHaveLength(19);
    for (const code of PRODUCT_IMPORT_ROW_ERRORS) {
      expect(rowError[code].trim().length, `rowError.${code}`).toBeGreaterThan(0);
    }
  });

  it('covers all 8 import problems', () => {
    const error = messages.inventory.products.import.error;
    const problems: ProductImportProblem[] = [
      'fileInvalid',
      'limit',
      'expired',
      'inProgress',
      'forbidden',
      'alreadyApplied',
      'nothingToApply',
      'generic',
    ];
    for (const problem of problems) {
      expect(error[problem].trim().length, `error.${problem}`).toBeGreaterThan(0);
    }
  });

  it('keeps the booking package and customer import namespaces intact', () => {
    expect(messages.settings.booking.packages.import.error.fileInvalid).toBe(
      'File không đọc được. Hãy dùng file .xlsx theo mẫu, tối đa 5 MB.',
    );
    expect(messages.settings.booking.packages.import.rowError.service_not_found).toBe(
      'Không tìm thấy dịch vụ',
    );
    expect(messages.customers.import.error.limit).toBe(
      'Đã đạt giới hạn nhập hôm nay. Hãy thử lại vào ngày mai.',
    );
    expect(messages.customers.import.rowError.phone_invalid).toBe('SĐT không hợp lệ');
  });
});

const ALL = { all: true, branchIds: [], own: false, assigned: false };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.view': ALL, 'inventory.manage': ALL },
};
const IMPORT_ID = uid(80);
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const preview = {
  id: IMPORT_ID,
  status: 'previewed',
  rowCount: 10,
  summary: {
    valid: 8,
    invalid: 2,
    newProducts: 5,
    existingProducts: 3,
    stockLines: 6,
    documents: 2,
    linesWithoutCost: 1,
    repeatOpeningWarehouses: 0,
  },
  errors: [
    { row: 3, code: 'code_invalid' },
    { row: 5, code: 'warehouse_not_found' },
  ],
  fileExpiresAt: '2026-12-20T00:00:00Z',
};
const done = {
  ...preview,
  status: 'completed',
  processedRows: 10,
  created: 5,
  updated: 3,
  invalid: 2,
  documents: 2,
  stockLines: 6,
  createdAt: '2026-12-18T00:00:00Z',
};

function setup(
  over: (c: Call) => Response | Promise<Response> | undefined = () => undefined,
  me = owner,
) {
  return mockApi((c: Call) => {
    const custom = over(c);
    if (custom) return custom;
    if (c.path === '/me') return json(me);
    if (c.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (c.path === '/inventory/warehouses') return json({ items: [], nextCursor: null });
    if (c.path === '/inventory/products' && c.method === 'GET')
      return json({ items: [], nextCursor: null });
    if (c.path === '/inventory/product-imports/template')
      return new Response(new Uint8Array([80, 75, 3, 4]), { headers: { 'Content-Type': XLSX } });
    if (c.path === '/inventory/product-imports' && c.method === 'POST') return json(preview, 201);
    if (c.path === `/inventory/product-imports/${IMPORT_ID}/confirm`) return json(done);
    return undefined;
  });
}
const isPreviewPost = (c: Call) => c.path === '/inventory/product-imports' && c.method === 'POST';
const confirms = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/confirm'));
const products = (calls: Call[]) =>
  calls.filter((c) => c.path === '/inventory/products' && c.method === 'GET');
async function openDialog() {
  renderScreen(<Page />);
  await userEvent.click(await screen.findByRole('button', { name: 'Nhập từ Excel' }));
  return screen.findByRole('dialog', { name: 'Nhập sản phẩm và tồn đầu kỳ từ Excel' });
}
async function upload(dialog: HTMLElement, name = 'sp.xlsx', size = 6) {
  const file = new File([new Uint8Array(size)], name, { type: 'application/octet-stream' });
  await userEvent.upload(
    within(dialog).getByLabelText('Chọn file .xlsx') as HTMLInputElement,
    file,
    { applyAccept: false },
  );
}
async function toPreview(dialog: HTMLElement) {
  await upload(dialog);
  return within(dialog).findByRole('button', { name: 'Nhập 8 dòng hợp lệ' });
}

describe('product import dialog', () => {
  it('shows the button to manage-all only and opens the dialog (C1)', async () => {
    setup();
    const dialog = await openDialog();
    expect(dialog).toBeTruthy();
  });

  it.each([
    ['view only', { 'inventory.view': ALL }],
    ['manage branch', { 'inventory.manage': { ...ALL, all: false, branchIds: [uid(2)] } }],
  ])('hides the button for %s (C2)', async (_n, permissions) => {
    const me: Me = { ...owner, isOwner: false, permissions };
    setup(() => undefined, me);
    renderScreen(<Page />);
    await screen.findByText('Sản phẩm & kho');
    await waitFor(() => expect(screen.getByRole('searchbox')).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Nhập từ Excel' })).toBeNull();
  });

  it('shows the button to a custom role with manage all (C3)', async () => {
    const me: Me = { ...owner, isOwner: false, permissions: { 'inventory.manage': ALL } };
    setup(() => undefined, me);
    renderScreen(<Page />);
    expect(await screen.findByRole('button', { name: 'Nhập từ Excel' })).toBeTruthy();
  });

  it('downloads the template through the authenticated session (C4)', async () => {
    const calls = setup();
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tải file mẫu' }));
    await waitFor(() =>
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:product-import-template'),
    );
    const got = calls.find((c) => c.path === '/inventory/product-imports/template')!;
    expect(got.headers['authorization']).toBe('Bearer T');
    expect(downloads).toEqual([
      { href: 'blob:product-import-template', download: 'mau-nhap-san-pham-ton-dau-ky.xlsx' },
    ]);
  });

  it.each([
    ['wrong extension', 'sp.xls', 6],
    ['empty', 'sp.xlsx', 0],
    ['too big', 'sp.xlsx', 5 * 1024 * 1024 + 1],
  ])('rejects %s without a request (C5)', async (_n, name, size) => {
    const calls = setup();
    const dialog = await openDialog();
    await upload(dialog, name, size);
    expect(await within(dialog).findByText(/File không đọc được/)).toBeTruthy();
    expect(calls.filter(isPreviewPost)).toHaveLength(0);
  });

  it('shows counts, warnings and row errors after upload (C6)', async () => {
    const calls = setup();
    const dialog = await openDialog();
    await toPreview(dialog);
    expect(calls.filter(isPreviewPost)[0]!.headers['content-type']).toBe(XLSX);
    for (const [label, count] of [
      ['Hợp lệ', '8'],
      ['Lỗi', '2'],
      ['Phiếu nhập', '2'],
    ] as const)
      expect(
        within(dialog).getByText(label, { selector: 'dt' }).nextElementSibling?.textContent,
      ).toBe(count);
    for (const line of [
      'Sản phẩm mới: 5',
      'Sản phẩm cập nhật: 3',
      'Dòng tồn: 6',
      'Dòng chưa có giá vốn: 1',
    ])
      expect(within(dialog).getByText(line)).toBeTruthy();
    expect(within(dialog).getByText(/Tồn đầu kỳ chỉ nên nhập một lần/)).toBeTruthy();
    const errors = within(dialog).getByRole('table', { name: 'Các dòng lỗi' });
    expect(within(errors).getByText('Dòng 3')).toBeTruthy();
    expect(within(errors).getByText('Mã sản phẩm không hợp lệ.')).toBeTruthy();
    expect(within(errors).getByText('Dòng 5')).toBeTruthy();
    expect(within(errors).getByText('Không tìm thấy kho theo tên này.')).toBeTruthy();
  });

  it('warns about repeated opening warehouses (C7)', async () => {
    setup((c) =>
      isPreviewPost(c)
        ? json({ ...preview, summary: { ...preview.summary, repeatOpeningWarehouses: 2 } }, 201)
        : undefined,
    );
    const dialog = await openDialog();
    await toPreview(dialog);
    expect(within(dialog).getByText(/Có 2 kho đã có tồn đầu kỳ/)).toBeTruthy();
  });

  it('keeps confirmation inert at valid 0 (C8)', async () => {
    const calls = setup((c) =>
      isPreviewPost(c)
        ? json({ ...preview, summary: { ...preview.summary, valid: 0 } }, 201)
        : undefined,
    );
    const dialog = await openDialog();
    await upload(dialog);
    const confirm = await within(dialog).findByRole('button', { name: 'Nhập 0 dòng hợp lệ' });
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(confirm);
    expect(confirms(calls)).toHaveLength(0);
  });

  it('confirms and shows the result with a link to documents (C9)', async () => {
    const calls = setup();
    const dialog = await openDialog();
    const before = products(calls).length;
    await userEvent.click(await toPreview(dialog));
    const status = await within(dialog).findByRole('status');
    expect(status.textContent).toBe(
      'Đã tạo 5 sản phẩm mới, cập nhật 3 sản phẩm và 2 phiếu nhập tồn đầu kỳ.',
    );
    expect(within(dialog).getByRole('link', { name: 'Xem phiếu kho' }).getAttribute('href')).toBe(
      '/kho/phieu',
    );
    await waitFor(() => expect(products(calls).length).toBeGreaterThan(before));
  });

  it('shows no link when no document was created (C10)', async () => {
    setup((c) => (c.path.endsWith('/confirm') ? json({ ...done, documents: 0 }) : undefined));
    const dialog = await openDialog();
    await userEvent.click(await toPreview(dialog));
    expect(await within(dialog).findByText('Không tạo phiếu nhập nào.')).toBeTruthy();
    expect(within(dialog).queryByRole('link', { name: 'Xem phiếu kho' })).toBeNull();
  });

  it('returns to file selection when the preview expired (C11)', async () => {
    setup((c) => (c.path.endsWith('/confirm') ? problem(409, 'IMPORT_EXPIRED') : undefined));
    const dialog = await openDialog();
    await userEvent.click(await toPreview(dialog));
    expect(await within(dialog).findByText(/File xem trước đã hết hạn/)).toBeTruthy();
    expect(within(dialog).getByLabelText('Chọn file .xlsx')).toBeTruthy();
  });

  it('refreshes products when already applied (C12)', async () => {
    const calls = setup((c) =>
      c.path.endsWith('/confirm') ? problem(409, 'IMPORT_ALREADY_APPLIED') : undefined,
    );
    const dialog = await openDialog();
    const before = products(calls).length;
    await userEvent.click(await toPreview(dialog));
    expect(await within(dialog).findByText(/Lần nhập này đã được áp rồi/)).toBeTruthy();
    await waitFor(() => expect(products(calls).length).toBeGreaterThan(before));
  });

  it('explains nothing to apply (C13)', async () => {
    setup((c) =>
      c.path.endsWith('/confirm') ? problem(422, 'IMPORT_NOTHING_TO_APPLY') : undefined,
    );
    const dialog = await openDialog();
    await userEvent.click(await toPreview(dialog));
    expect(await within(dialog).findByText(/Không còn dòng hợp lệ nào để nhập/)).toBeTruthy();
  });

  it('maps a product code conflict to the inventory error text (C14)', async () => {
    setup((c) => (c.path.endsWith('/confirm') ? problem(409, 'PRODUCT_CODE_TAKEN') : undefined));
    const dialog = await openDialog();
    await userEvent.click(await toPreview(dialog));
    expect(await within(dialog).findByText('Mã sản phẩm đã được sử dụng.')).toBeTruthy();
  });

  it.each([
    [409, 'IMPORT_LIMIT', /Đã đạt giới hạn nhập hôm nay/],
    [422, 'IMPORT_FILE_INVALID', /File không đọc được/],
    [403, 'FORBIDDEN', /Bạn không có quyền nhập sản phẩm/],
  ])('maps preview %s %s (C15)', async (status, code, text) => {
    setup((c) => (isPreviewPost(c) ? problem(status, code) : undefined));
    const dialog = await openDialog();
    await upload(dialog);
    expect(await within(dialog).findByText(text)).toBeTruthy();
  });

  it('falls back to the generic text on an unknown 500 (C16)', async () => {
    setup((c) => (isPreviewPost(c) ? problem(500, 'WHATEVER') : undefined));
    const dialog = await openDialog();
    await upload(dialog);
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
  });

  it('notes truncation when 500 error rows are returned (C16)', async () => {
    const errors = Array.from({ length: 500 }, (_, i) => ({ row: i + 2, code: 'code_invalid' }));
    setup((c) => (isPreviewPost(c) ? json({ ...preview, errors }, 201) : undefined));
    const dialog = await openDialog();
    await toPreview(dialog);
    expect(within(dialog).getByText('Chỉ hiển thị 500 dòng đầu.')).toBeTruthy();
  });

  it('sends a single confirm on a fast double click (C17)', async () => {
    const calls = setup((c) =>
      c.path.endsWith('/confirm')
        ? new Promise<Response>((resolve) => setTimeout(() => resolve(json(done)), 50))
        : undefined,
    );
    const dialog = await openDialog();
    const confirm = await toPreview(dialog);
    await userEvent.dblClick(confirm);
    await within(dialog).findByRole('status');
    expect(confirms(calls)).toHaveLength(1);
  });
});
