// @vitest-environment jsdom
import { File as NodeFile } from 'node:buffer';
import type { CustomerMatchImport, CustomerMatchRow } from '@spamkt/shared';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/khach-hang/page';
import { json, ownerMe, polyfillDialog, renderScreen, uid } from './helpers/api-harness';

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
const PATH = `/customers/match-imports/${IMPORT_ID}`;
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const CUSTOMER_ID = uid(81);
const preview: CustomerMatchImport = {
  id: IMPORT_ID,
  status: 'previewed',
  rowCount: 3,
  processedRows: 0,
  matched: 1,
  applied: 0,
  unmatched: 2,
  matchedBy: { code_name: 1 },
  reasons: { not_found: 1, name_conflict: 1 },
  failureCode: null,
  createdAt: '2026-12-01T00:00:00Z',
  completedAt: null,
  fileExpiresAt: '2026-12-08T00:00:00Z',
  fileAvailable: true,
  segment: null,
};
const row = (over: Partial<CustomerMatchRow>): CustomerMatchRow => ({
  row: 2,
  outcome: 'matched',
  matchedBy: 'code_name',
  reason: null,
  code: 'KH0001',
  name: 'Thu Thử',
  phoneMasked: '09xx xxx 123',
  customer: { id: CUSTOMER_ID, name: 'KH0001 Thu' },
  zaloName: null,
  candidates: [],
  filled: [],
  kept: [],
  warning: null,
  ...over,
});
const unmatched = { outcome: 'unmatched', matchedBy: null, customer: null } as const;

function setup() {
  const calls: string[] = [];
  let current = preview;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      const path = url.pathname.replace(/^\/api/, '');
      calls.push(`${request.method} ${path}${url.search}`);
      if (path === '/me') return json(importer);
      if (path === '/customer-tags' || path === '/customers/duplicates') return json({ items: [] });
      if (path === '/customers') return json({ items: [], nextCursor: null });
      if (path === '/customers/match-imports') return json(current, 201);
      if (path === `${PATH}/confirm`) {
        current = { ...preview, status: 'completed', processedRows: 3, applied: 1 };
        return json({ ...preview, status: 'completed', processedRows: 3, applied: 1 }, 202);
      }
      if (path === `${PATH}/rows/download`)
        return new Response(new Uint8Array([80, 75, 3, 4]), { headers: { 'Content-Type': XLSX } });
      if (path === `${PATH}/rows`)
        return json({
          items:
            url.searchParams.get('outcome') === 'matched'
              ? [
                  row(
                    current.status === 'completed'
                      ? { filled: ['customer_code', 'phone'], kept: ['full_name'] }
                      : {},
                  ),
                ]
              : [
                  row({ ...unmatched, row: 3, reason: 'not_found' }),
                  row({
                    ...unmatched,
                    row: 4,
                    reason: 'name_conflict',
                    customer: { id: CUSTOMER_ID, name: 'KH0009 Thu' },
                  }),
                ],
          nextCursor: null,
        });
      if (path === PATH) return json(current);
      throw new Error(`Unexpected test request: ${request.method} ${path}`);
    }),
  );
  return calls;
}

async function openMatch() {
  await userEvent.click(await screen.findByRole('button', { name: 'Nhập' }));
  const dialog = await screen.findByRole('dialog', { name: 'Nhập khách hàng từ Excel' });
  await userEvent.click(within(dialog).getByRole('tab', { name: 'Ghép với khách có sẵn' }));
  return within(dialog);
}
async function upload(dialog: Awaited<ReturnType<typeof openMatch>>) {
  await userEvent.upload(
    dialog.getByLabelText('Chọn file khách của spa (.xlsx)'),
    new File([new Uint8Array([80, 75, 3, 4])], 'khach.xlsx'),
  );
  await dialog.findByText('KH0001 · Thu Thử · 09xx xxx 123');
}

describe('match import dialog', () => {
  beforeEach(() => window.localStorage.clear());

  it('previews both lists and changes nothing until confirmed', async () => {
    const calls = setup();
    renderScreen(<Page />);
    const dialog = await openMatch();
    await upload(dialog);
    expect(dialog.getByText(/chưa khách nào bị sửa/)).toBeTruthy();
    expect(dialog.getByRole('link', { name: 'KH0001 Thu' }).getAttribute('href')).toBe(
      `/khach-hang/${CUSTOMER_ID}`,
    );
    await userEvent.click(dialog.getByRole('tab', { name: 'Chưa ghép được' }));
    expect(
      await dialog.findByText('Trùng tên nhưng khách đã có mã khác hoặc SĐT khác'),
    ).toBeTruthy();
    expect(dialog.getByRole('link', { name: 'KH0009 Thu' })).toBeTruthy();
    expect(calls.some((c) => c.includes('/confirm'))).toBe(false);

    await userEvent.selectOptions(dialog.getByLabelText('Lọc'), 'not_found');
    await waitFor(() =>
      expect(calls).toContain(`GET ${PATH}/rows?outcome=unmatched&reason=not_found`),
    );
    await userEvent.click(dialog.getByRole('button', { name: 'Tải danh sách .xlsx' }));
    await waitFor(() =>
      expect(clickedDownloads.map((d) => d.download)).toEqual(['khach-chua-ghep.xlsx']),
    );
  });

  it('confirms once and shows what was filled and kept', async () => {
    const calls = setup();
    renderScreen(<Page />);
    const dialog = await openMatch();
    await upload(dialog);
    await userEvent.click(dialog.getByRole('button', { name: 'Điền thông tin cho 1 khách' }));
    expect(await dialog.findByText('Đã ghép 1 khách, 2 dòng chưa ghép được.')).toBeTruthy();
    expect(await dialog.findByText('Đã điền: mã KH, SĐT')).toBeTruthy();
    expect(dialog.getByText('Giữ nguyên: họ tên')).toBeTruthy();
    expect(calls.filter((c) => c.endsWith('/confirm'))).toHaveLength(1);
    expect(dialog.queryByRole('button', { name: /^Điền thông tin/ })).toBeNull();
  });

  it('reopens the last result by its id only', async () => {
    window.localStorage.setItem('spamkt:last-match-import', IMPORT_ID);
    setup();
    renderScreen(<Page />);
    const dialog = await openMatch();
    await userEvent.click(dialog.getByRole('button', { name: 'Xem lần ghép gần nhất' }));
    expect(await dialog.findByText('KH0001 · Thu Thử · 09xx xxx 123')).toBeTruthy();
    expect(Object.values(window.localStorage)).toEqual([IMPORT_ID]);
  });
});
