// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import type { CustomerImportPreview, CustomerImportStatus } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/khach-hang/page';
import { json, ownerMe, polyfillDialog, problem, renderScreen, uid } from './helpers/api-harness';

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

const NativeRequest = Request;
const NativeURL = URL;
const createObjectURL = vi.fn(() => 'blob:customer-import-template');
const revokeObjectURL = vi.fn();
const clickedDownloads: { href: string; download: string }[] = [];
beforeEach(() => {
  polyfillDialog();
  vi.stubGlobal('scrollTo', vi.fn());
  // Node's fetch needs native Blob/File bytes and absolute URLs; browsers supply both.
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
  clickedDownloads.length = 0;
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    clickedDownloads.push({ href: this.href, download: this.download });
  });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const viewer = { ...ownerMe, permissions: { 'customer.view': ALL } };
const importer = { ...viewer, permissions: { ...viewer.permissions, 'customer.import': ALL } };
const IMPORT_ID = uid(80);
const STATUS_PATH = `/customers/imports/${IMPORT_ID}`;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const FILE_INVALID =
  'File không đọc được. Hãy dùng file .xlsx theo mẫu, tối đa 5 MB và 5.000 dòng.';
const preview: CustomerImportPreview = {
  id: IMPORT_ID,
  status: 'previewed',
  rowCount: 10,
  valid: 8,
  duplicate: 1,
  invalid: 1,
  errors: [
    { row: 3, code: 'phone_exists', phoneMasked: '09xx xxx 123' },
    { row: 5, code: 'name_required' },
  ],
  fileExpiresAt: '2026-12-02T00:00:00Z',
};
const running: CustomerImportStatus = {
  id: IMPORT_ID,
  status: 'running',
  rowCount: 10,
  preview: { valid: 8, duplicate: 1, invalid: 1 },
  processedRows: 2,
  created: 2,
  duplicate: 0,
  invalid: 0,
  errors: [],
  failureCode: null,
  createdAt: '2026-12-01T00:00:00Z',
  confirmedAt: '2026-12-01T00:01:00Z',
  completedAt: null,
  fileExpiresAt: preview.fileExpiresAt,
};

interface ImportCall {
  method: string;
  path: string;
  headers: Headers;
  bytes: Uint8Array;
}

function setup(
  me: unknown = importer,
  over: (call: ImportCall) => Response | undefined = () => undefined,
) {
  const calls: ImportCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const call = {
        method: request.method,
        path: new URL(request.url).pathname.replace(/^\/api/, ''),
        headers: request.headers,
        bytes: new Uint8Array(await request.arrayBuffer()),
      };
      calls.push(call);
      const custom = over(call);
      if (custom) return custom;
      if (call.path === '/me') return json(me);
      if (call.path === '/customer-tags') return json({ items: [] });
      if (call.path === '/customers/duplicates') return json({ items: [] });
      if (call.path === '/customers') return json({ items: [], nextCursor: null });
      if (call.path === '/customers/imports/template')
        return new Response(new Uint8Array([80, 75, 3, 4]), {
          headers: { 'Content-Type': XLSX },
        });
      if (call.path === '/customers/imports' && call.method === 'POST') return json(preview, 201);
      if (call.path === `${STATUS_PATH}/confirm`)
        return json({ ...running, processedRows: 0, created: 0 }, 202);
      if (call.path === STATUS_PATH) return json(running);
      throw new Error(`Unexpected test request: ${call.method} ${call.path}`);
    }),
  );
  return calls;
}

async function openDialog() {
  await userEvent.click(await screen.findByRole('button', { name: 'Nhập' }));
  return screen.findByRole('dialog', { name: 'Nhập khách hàng từ Excel' });
}

async function upload(dialog: HTMLElement) {
  const file = new File([new Uint8Array([80, 75, 3, 4, 0, 255])], 'khach.XLSX', {
    type: 'application/octet-stream',
  });
  const input = within(dialog).getByLabelText('Chọn file .xlsx') as HTMLInputElement;
  await userEvent.upload(input, file);
  await within(dialog).findByRole('button', { name: /^Nhập \d+ khách$/ });
  return { file, input };
}

describe('customer import dialog', () => {
  it('hides the import action without customer.import', async () => {
    const calls = setup(viewer);
    renderScreen(<Page />);
    await screen.findByText('Chưa có khách nào trong phạm vi của bạn.');
    expect(screen.queryByRole('button', { name: 'Nhập' })).toBeNull();
    expect(calls.some((call) => call.path.startsWith('/customers/imports'))).toBe(false);
  });

  it('opens with customer.import even without customer.edit', async () => {
    setup();
    renderScreen(<Page />);
    const dialog = await openDialog();
    expect(within(dialog).getByLabelText('Chọn file .xlsx')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thêm khách hàng' })).toBeNull();
  });

  it('downloads a binary template through the authenticated session', async () => {
    const calls = setup();
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tải file mẫu' }));
    await waitFor(() =>
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:customer-import-template'),
    );
    const downloads = calls.filter((call) => call.path === '/customers/imports/template');
    expect(downloads).toHaveLength(1);
    expect(downloads[0]?.method).toBe('GET');
    expect(downloads[0]?.headers.get('Authorization')).toBe('Bearer T');
    expect(createObjectURL.mock.calls).toHaveLength(1);
    expect(clickedDownloads).toEqual([
      { href: 'blob:customer-import-template', download: 'mau-nhap-khach.xlsx' },
    ]);
    expect(within(dialog).queryByRole('alert')).toBeNull();
  });

  it('uploads original bytes with the XLSX media type and shows server counts and masked errors', async () => {
    const calls = setup();
    renderScreen(<Page />);
    const dialog = await openDialog();
    const { file, input } = await upload(dialog);
    const posts = calls.filter((call) => call.path === '/customers/imports');
    expect(posts).toHaveLength(1);
    expect(posts[0]?.headers.get('Content-Type')).toBe(XLSX);
    expect(posts[0]?.headers.get('Authorization')).toBe('Bearer T');
    expect(posts[0]?.bytes).toEqual(new Uint8Array(await file.arrayBuffer()));
    expect(input.value).toBe('');
    for (const [label, count] of [
      ['Hợp lệ', '8'],
      ['Trùng', '1'],
      ['Lỗi', '1'],
    ] as const) {
      const term = within(dialog).getByText(label, { selector: 'dt' });
      expect(term.nextElementSibling?.textContent).toBe(count);
    }
    expect(within(dialog).getByText('Thiếu họ tên: 1')).toBeTruthy();
    expect(within(dialog).getByText('SĐT đã có trong hệ thống: 1')).toBeTruthy();
    expect(within(dialog).getByText('09xx xxx 123')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/\d{10}/);
  });

  it('notes the first 500 errors when the server rejected more rows', async () => {
    setup(importer, (call) =>
      call.path === '/customers/imports'
        ? json(
            {
              ...preview,
              rowCount: 528,
              duplicate: 20,
              invalid: 500,
              errors: Array.from({ length: 500 }, (_, i) => ({
                row: i + 2,
                code: 'phone_invalid',
              })),
            },
            201,
          )
        : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await upload(dialog);
    expect(within(dialog).getByText('Chỉ hiển thị 500 dòng đầu.')).toBeTruthy();
  });

  it('keeps confirmation inert when there are no valid rows', async () => {
    const calls = setup(importer, (call) =>
      call.path === '/customers/imports' ? json({ ...preview, valid: 0 }, 201) : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await upload(dialog);
    const confirm = within(dialog).getByRole('button', { name: 'Nhập 0 khách' });
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(confirm);
    expect(calls.some((call) => call.path.endsWith('/confirm'))).toBe(false);
  });

  it.each([
    [422, 'IMPORT_FILE_INVALID', FILE_INVALID],
    [409, 'IMPORT_LIMIT', 'Đã đạt giới hạn nhập hôm nay. Hãy thử lại vào ngày mai.'],
  ])('announces upload error %i %s', async (status, code, sentence) => {
    setup(importer, (call) =>
      call.path === '/customers/imports' ? problem(status, code) : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.upload(
      within(dialog).getByLabelText('Chọn file .xlsx'),
      new File(['bytes'], 'khach.xlsx'),
    );
    expect((await within(dialog).findByRole('alert')).textContent).toBe(sentence);
  });

  it('rejects a CSV before uploading it', async () => {
    const calls = setup();
    renderScreen(<Page />);
    const dialog = await openDialog();
    fireEvent.change(within(dialog).getByLabelText('Chọn file .xlsx'), {
      target: { files: [new File(['a,b'], 'khach.csv')] },
    });
    expect((await within(dialog).findByRole('alert')).textContent).toBe(FILE_INVALID);
    expect(calls.some((call) => call.path === '/customers/imports')).toBe(false);
  });

  it('polls progress to completion, displays result errors without phones, and refreshes customer caches', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    const calls = setup(importer, (call) => {
      if (call.path !== STATUS_PATH) return undefined;
      polls++;
      return json(
        polls === 1
          ? running
          : {
              ...running,
              status: 'completed',
              processedRows: 10,
              created: 8,
              duplicate: 1,
              invalid: 1,
              errors: [{ row: 4, code: 'branch_invalid' }],
            },
      );
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<Page />, client);
    const dialog = await openDialog();
    await upload(dialog);
    client.setQueryData(['customers', 'duplicates', '*'], { items: [] });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nhập 8 khách' }));
    await within(dialog).findByText('Đã xử lý 2/10 dòng');
    const progress = within(dialog).getByRole('progressbar') as HTMLProgressElement;
    expect(progress.value).toBe(2);
    expect(progress.max).toBe(10);
    expect(
      within(dialog).getByText('Việc nhập vẫn chạy nền, bạn có thể đóng hộp thoại.'),
    ).toBeTruthy();
    expect(polls).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(await within(dialog).findByText('Đã tạo 8 khách, bỏ qua 1 trùng, 1 lỗi.')).toBeTruthy();
    expect(within(dialog).getByText('Cơ sở không hợp lệ hoặc ngoài quyền của bạn')).toBeTruthy();
    expect(within(dialog).queryByRole('columnheader', { name: 'SĐT' })).toBeNull();
    await waitFor(() => expect(calls.filter((call) => call.path === '/customers')).toHaveLength(2));
    expect(client.getQueryState(['customers', 'duplicates', '*'])?.isInvalidated).toBe(true);
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(polls).toBe(2);
    expect(calls.filter((call) => call.path.endsWith('/confirm'))).toHaveLength(1);
  });

  it('stops polling after a 404 and announces forbidden', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    setup(importer, (call) => {
      if (call.path !== STATUS_PATH) return undefined;
      polls++;
      return polls === 1 ? json(running) : problem(404, 'NOT_FOUND');
    });
    renderScreen(<Page />);
    const dialog = await openDialog();
    await upload(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nhập 8 khách' }));
    await within(dialog).findByText('Đã xử lý 2/10 dòng');
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Bạn không có quyền nhập khách.',
    );
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(polls).toBe(2);
  });

  it.each([
    ['failed', 'Lần nhập này không hoàn tất. Hãy thử lại.'],
    ['expired', 'File đã hết hạn. Hãy chọn file và xem trước lại.'],
  ])('shows the safe sentence for %s and stops polling', async (status, sentence) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const calls = setup(importer, (call) =>
      call.path === STATUS_PATH ? json({ ...running, status, failureCode: 'x_y' }) : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await upload(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Nhập 8 khách' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(sentence);
    expect(document.body.textContent).not.toContain('x_y');
    await act(() => vi.advanceTimersByTimeAsync(6000));
    expect(calls.filter((call) => call.path === STATUS_PATH)).toHaveLength(1);
  });

  it('can choose a different file and starts fresh after closing', async () => {
    setup();
    renderScreen(<Page />);
    let dialog = await openDialog();
    await upload(dialog);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Chọn file khác' }));
    expect(within(dialog).getByLabelText('Chọn file .xlsx')).toBeTruthy();
    await upload(dialog);
    await userEvent.click(within(dialog).getAllByRole('button', { name: 'Đóng' }).at(-1)!);
    dialog = await openDialog();
    expect(within(dialog).getByLabelText('Chọn file .xlsx')).toBeTruthy();
    expect(within(dialog).queryByRole('button', { name: 'Nhập 8 khách' })).toBeNull();
  });
});
