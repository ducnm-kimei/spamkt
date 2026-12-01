// @vitest-environment jsdom
import type { CustomerExportStatus } from '@spamkt/shared';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/khach-hang/page';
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

beforeEach(() => {
  polyfillDialog();
  vi.stubGlobal('scrollTo', vi.fn());
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof ALL>) => ({ ...ownerMe, permissions });
const viewer = meWith({ 'customer.view': ALL });
const exporter = meWith({ 'customer.view': ALL, 'customer.export': ALL });
const exportOnly = meWith({ 'customer.export': ALL });
const EXPORT_ID = uid(80);
const STATUS_PATH = `/customers/exports/${EXPORT_ID}`;

const pending: CustomerExportStatus = {
  id: EXPORT_ID,
  status: 'pending',
  format: 'xlsx',
  rowCount: 3,
  createdAt: '2026-12-01T00:00:00Z',
  completedAt: null,
  fileExpiresAt: null,
  failureCode: null,
};
const ready: CustomerExportStatus = {
  ...pending,
  status: 'ready',
  completedAt: '2026-12-01T00:01:00Z',
  fileExpiresAt: '2026-12-02T00:01:00Z',
};

function setup(
  me: unknown = exporter,
  over: (call: Call) => Response | undefined = () => undefined,
) {
  return mockApi((call) => {
    const custom = over(call);
    if (custom) return custom;
    if (call.path === '/me') return json(me);
    if (call.path === '/customer-tags') return json({ items: [] });
    if (call.path === '/customers/duplicates') return json({ items: [] });
    if (call.path === '/customers' && call.method === 'GET')
      return json({ items: [], nextCursor: null });
    if (call.path === '/customers/exports' && call.method === 'POST') return json(pending, 202);
    if (call.path === STATUS_PATH) return json(pending);
    return undefined;
  });
}

async function openDialog() {
  await userEvent.click(await screen.findByRole('button', { name: 'Xuất' }));
  return screen.findByRole('dialog', { name: 'Xuất danh sách khách' });
}

describe('customer export action', () => {
  it('only shows Xuất when both customer.export and customer.view are present', async () => {
    setup(viewer);
    renderScreen(<Page />);
    await screen.findByText('Chưa có khách nào trong phạm vi của bạn.');
    expect(screen.queryByRole('button', { name: 'Xuất' })).toBeNull();

    cleanup();
    setup(exporter);
    renderScreen(<Page />);
    expect(await screen.findByRole('button', { name: 'Xuất' })).toBeTruthy();

    cleanup();
    setup(exportOnly);
    renderScreen(<Page />);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Xuất' })).toBeNull());
  });

  it('confirms filters and ignores search when creating an export', async () => {
    const calls = setup();
    renderScreen(<Page />);
    await screen.findByText('Chưa có khách nào trong phạm vi của bạn.');
    await userEvent.selectOptions(screen.getByLabelText('Nguồn'), 'zalo');
    await userEvent.type(screen.getByLabelText('Tìm khách hàng'), 'an');
    await new Promise((resolve) => setTimeout(resolve, 350));
    const dialog = await openDialog();

    expect(within(dialog).getByText('Nguồn: Zalo')).toBeTruthy();
    expect(within(dialog).getByText('Ô tìm kiếm không áp dụng cho file xuất.')).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    await waitFor(() =>
      expect(calls.find((call) => call.path === '/customers/exports')?.body).toEqual({
        source: 'zalo',
      }),
    );
  });

  it('closes the confirmation when Hủy is clicked', async () => {
    setup();
    renderScreen(<Page />);
    const dialog = await openDialog();
    // The confirmation's own Hủy was merged into the footer Đóng (S7-21c): one close action, no duplicate.
    expect(within(dialog).queryByRole('button', { name: 'Hủy' })).toBeNull();
    const closers = within(dialog).getAllByRole('button', { name: 'Đóng' });
    await userEvent.click(closers[closers.length - 1] as HTMLElement);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('polls pending and running exports until they are ready', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let polls = 0;
    setup(exporter, (call) => {
      if (call.path !== STATUS_PATH) return undefined;
      polls += 1;
      return json(polls === 1 ? { ...pending, status: 'running' } : ready);
    });
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    expect((await within(dialog).findByRole('status')).textContent).toBe('Đang tạo file…');
    expect(polls).toBe(1);
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(await within(dialog).findByText('File đã sẵn sàng (3 khách).')).toBeTruthy();
    expect(polls).toBe(2);
  });

  it('fetches the short-lived download URL only after clicking Tải file', async () => {
    const downloadUrl = 'https://files.example.test/customer-export.xlsx';
    const calls = setup(exporter, (call) => {
      if (call.path === STATUS_PATH) return json(ready);
      if (call.path === `/customers/exports/${EXPORT_ID}/download`)
        return json({ url: downloadUrl, expiresAt: '2026-12-01T01:00:00Z' });
      return undefined;
    });
    let clickedHref: string | null = null;
    const clicked = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedHref = this.href;
    });
    const logs = [vi.spyOn(console, 'error'), vi.spyOn(console, 'warn'), vi.spyOn(console, 'log')];
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    expect(await within(dialog).findByText('File đã sẵn sàng (3 khách).')).toBeTruthy();
    expect(calls.filter((call) => call.path.endsWith('/download'))).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tải file' }));
    await waitFor(() => expect(clicked).toHaveBeenCalledTimes(1));
    expect(calls.filter((call) => call.path.endsWith('/download'))).toHaveLength(1);
    expect(clickedHref).toBe(downloadUrl);
    expect(document.body.textContent).not.toContain(downloadUrl);
    expect(
      logs.flatMap((log) => log.mock.calls.flat()).some((value) => value === downloadUrl),
    ).toBe(false);
  });

  it.each([
    [
      409,
      'EXPORT_LIMIT',
      'Đã đạt giới hạn xuất: tối đa 5 lần mỗi ngày và 20.000 dòng mỗi lần. Hãy thu hẹp bộ lọc hoặc thử lại vào ngày mai.',
    ],
    [503, 'SERVICE_UNAVAILABLE', 'Chưa xuất được lúc này. Hãy thử lại sau.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền xuất danh sách khách.'],
  ])('announces POST error %i %s and keeps the start action', async (status, code, sentence) => {
    setup(exporter, (call) =>
      call.path === '/customers/exports' ? problem(status, code) : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(sentence);
    expect(within(dialog).getByRole('button', { name: 'Xuất file' })).toBeTruthy();
  });

  it('shows the safe failed sentence and can return to confirmation without failureCode', async () => {
    setup(exporter, (call) =>
      call.path === STATUS_PATH
        ? json({ ...ready, status: 'failed', failureCode: 'x_y' })
        : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Không tạo được file. Hãy thử lại.',
    );
    expect(document.body.textContent).not.toContain('x_y');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất lại' }));
    expect(within(dialog).getByText('Xuất danh sách khách theo bộ lọc hiện tại')).toBeTruthy();
  });

  it('shows the expired sentence', async () => {
    setup(exporter, (call) =>
      call.path === STATUS_PATH ? json({ ...ready, status: 'expired' }) : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    expect(within(dialog).getByText('File đã hết hạn. Hãy xuất lại.')).toBeTruthy();
  });

  it('announces a download failure without exposing the URL', async () => {
    setup(exporter, (call) =>
      call.path === STATUS_PATH
        ? json(ready)
        : call.path.endsWith('/download')
          ? problem(404, 'NOT_FOUND')
          : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xuất file' }));
    await within(dialog).findByText('File đã sẵn sàng (3 khách).');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tải file' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(
      'Chưa tải được file. Hãy thử lại.',
    );
  });
});
