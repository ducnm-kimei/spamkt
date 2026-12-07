// @vitest-environment jsdom
// S1-23b: "Nhật ký thao tác". A scripted fetch plays the API.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, problem } from './helpers/api-harness';
import { AuditLogPage } from '../components/audit/audit-log-page';
import { visibleNavItems } from '../components/app/nav';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const ID = (n: number) => `0190b2c0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;

const row = (n: number, over: Record<string, unknown> = {}) => ({
  id: ID(n),
  createdAt: '2026-10-31T17:30:00.000000Z',
  actor: { kind: 'user', id: ID(1), name: 'Chu Spa' },
  action: 'role.updated',
  objectType: 'role',
  objectId: ID(50 + n),
  before: null,
  after: { nameChanged: true },
  ip: null,
  device: null,
  requestId: null,
  ...over,
});

let urls: URL[] = [];
function mockApi(audit: (url: URL) => Response) {
  urls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(new Request(input, init).url);
      const path = url.pathname.replace('/api', '');
      if (path === '/users') {
        return json({ items: [{ id: ID(1), fullName: 'Chu Spa' }], nextCursor: null, total: 1 });
      }
      urls.push(url);
      return audit(url);
    }),
  );
}
function Boot({ children }: { children: React.ReactNode }) {
  useAuthSession().establish('T');
  return children;
}
function renderPage() {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <Boot>
            <AuditLogPage />
          </Boot>
        </AuthProvider>
      </QueryClientProvider>
    </IntlProvider>,
  );
}

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('audit log page', () => {
  it('labels customer actors without the removed-staff fallback', async () => {
    mockApi(() =>
      json({
        items: [row(2, { actor: { kind: 'customer', id: ID(9), name: null } })],
        nextCursor: null,
      }),
    );
    renderPage();
    expect(await screen.findByText('Khách hàng (app)')).toBeTruthy();
    expect(screen.queryByText('Nhân viên đã xóa')).toBeNull();
  });

  it('shows rows in Asia/Ho_Chi_Minh with readable values and "đã thay đổi" for the marker', async () => {
    mockApi(() =>
      json({
        items: [
          row(2, {
            action: 'role.created',
            after: {
              name: 'changed',
              permissions: [{ permission: 'customer.view', scope: 'branch' }],
              nameChanged: false,
            },
          }),
        ],
        nextCursor: null,
      }),
    );
    renderPage();
    const table = await screen.findByRole('region', { name: 'Nhật ký hoạt động' });
    expect(within(table).getByText('Tạo vai trò')).toBeTruthy();
    expect(screen.getByText('đã thay đổi')).toBeTruthy();
    expect(screen.getByText('customer.view (branch)')).toBeTruthy();
    expect(screen.getByText('Không')).toBeTruthy();
    // 17:30 UTC on 31/10 is 00:30 on 1/11 in Vietnam.
    expect(screen.getByText(/00:30:00/)).toBeTruthy();
    const params = urls[0]!.searchParams;
    const span = Date.parse(params.get('to')!) - Date.parse(params.get('from')!);
    expect(span).toBe(7 * 86_400_000);
  });

  it('loads more with the cursor and sends the filters', async () => {
    mockApi((url) =>
      url.searchParams.get('cursor')
        ? json({ items: [row(3)], nextCursor: null })
        : json({ items: [row(2)], nextCursor: 'abc' }),
    );
    renderPage();
    await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('cursor')).toBe('abc'));
    await waitFor(() =>
      expect(within(screen.getByRole('table')).getAllByText('Sửa vai trò')).toHaveLength(2),
    );
    await userEvent.selectOptions(screen.getByLabelText('Hành động'), 'role.deleted');
    await waitFor(() => expect(urls.at(-1)!.searchParams.get('action')).toBe('role.deleted'));
    await userEvent.selectOptions(screen.getByLabelText('Khoảng thời gian'), '90');
    await waitFor(() => {
      const p = urls.at(-1)!.searchParams;
      expect(Date.parse(p.get('to')!) - Date.parse(p.get('from')!)).toBe(90 * 86_400_000);
    });
  });

  it('keeps the old table while a changed filter loads, and pages once while a page is loading', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let releaseFilter!: () => void;
    const filterGate = new Promise<void>((r) => (releaseFilter = r));
    let pageCalls = 0;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(new Request(input, init).url);
        if (url.pathname.endsWith('/users')) return json({ items: [], nextCursor: null, total: 0 });
        if (url.searchParams.get('cursor')) {
          pageCalls++;
          await gate;
          return json({ items: [row(3)], nextCursor: null });
        }
        if (url.searchParams.get('action') === 'role.deleted') {
          await filterGate;
          return json({ items: [row(4, { action: 'role.deleted' })], nextCursor: null });
        }
        return json({ items: [row(2)], nextCursor: 'abc' });
      }),
    );
    renderPage();
    const more = await screen.findByRole('button', { name: 'Tải thêm' });
    await userEvent.click(more);
    await userEvent.click(more);
    await userEvent.click(more);
    expect(pageCalls).toBe(1);
    release();
    await waitFor(() =>
      expect(within(screen.getByRole('table')).getAllByText('Sửa vai trò')).toHaveLength(2),
    );
    // A new filter: the rows stay (placeholder data) rather than the table vanishing.
    await userEvent.selectOptions(screen.getByLabelText('Hành động'), 'role.deleted');
    expect(screen.getByRole('table')).toBeTruthy();
    expect(within(screen.getByRole('table')).getAllByText('Sửa vai trò').length).toBeGreaterThan(0);
    releaseFilter();
    expect(await screen.findByText('Xóa vai trò')).toBeTruthy();
  });

  it('shows the 403 page when the API refuses', async () => {
    mockApi(() => problem(403, 'PERMISSION_DENIED'));
    renderPage();
    expect(await screen.findByText('Bạn chưa có quyền truy cập')).toBeTruthy();
  });

  it('shows an empty state and an error with retry', async () => {
    mockApi(() => json({ items: [], nextCursor: null }));
    renderPage();
    expect(await screen.findByText(/Không có thao tác nào/)).toBeTruthy();
    cleanup();
    mockApi(() => problem(500, 'INTERNAL_ERROR'));
    renderPage();
    expect(await screen.findByText('Không tải được nhật ký.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
  });
});

describe('menu', () => {
  it('lists the audit log only for a user holding audit.view (display only)', () => {
    const none = { permissions: {} };
    const owner = {
      permissions: { 'audit.view': { all: true, assigned: false, own: false, branchIds: [] } },
    };
    expect(visibleNavItems(none).map((i) => i.key)).not.toContain('auditLog');
    expect(visibleNavItems(owner).map((i) => i.key)).toContain('auditLog');
  });
});
