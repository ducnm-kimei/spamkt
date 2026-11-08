// @vitest-environment jsdom
// S3-00d4: the activity log and "Tài khoản của tôi" follow the demo (cards, page heading, notice).
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, within } from '@testing-library/react';
import { IntlProvider } from 'use-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { json, problem } from './helpers/api-harness';
import { AccountPage } from '../components/account/account-page';
import { AuditLogPage } from '../components/audit/audit-log-page';
import { AuthProvider, useAuthSession } from '../lib/auth/auth-provider';
import { DEFAULT_LOCALE, messages, TIME_ZONE } from '../lib/i18n';

const ID = (n: number) => `0190b2c0-0000-7000-8000-0000000000${String(n).padStart(2, '0')}`;
const meBody = {
  user: { id: ID(1), fullName: 'Nguyễn Thị Lan', email: 'lan@spa.vn', phoneMasked: '09xx xxx 111' },
  isOwner: false,
  memberships: [
    {
      branch: { id: ID(2), name: 'Cơ sở Q1' },
      role: { id: ID(3), name: 'Lễ tân', systemKey: null },
    },
  ],
  branches: [{ id: ID(2), name: 'Cơ sở Q1' }],
  permissions: {},
};
const auditRow = {
  id: ID(5),
  createdAt: '2026-10-31T17:30:00.000000Z',
  actor: { kind: 'user', id: ID(1), name: 'Chu Spa' },
  action: 'role.updated',
  objectType: 'role',
  objectId: ID(55),
  before: null,
  after: { nameChanged: true },
  ip: null,
  device: null,
  requestId: null,
};

function mockApi(audit: () => Response) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(new Request(input, init).url).pathname.replace('/api', '');
      if (path === '/me') return json(meBody);
      if (path === '/me/sessions') return json({ items: [] });
      if (path === '/users') return json({ items: [], nextCursor: null, total: 0 });
      if (path === '/audit-logs') return audit();
      return new Response(null, { status: 204 });
    }),
  );
}
function Boot({ children }: { children: React.ReactNode }) {
  useAuthSession().establish('T');
  return children;
}
function renderIn(node: React.ReactNode) {
  return render(
    <IntlProvider locale={DEFAULT_LOCALE} messages={messages} timeZone={TIME_ZONE}>
      <QueryClientProvider client={new QueryClient()}>
        <AuthProvider>
          <Boot>{node}</Boot>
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

describe('activity log look', () => {
  it('has one h1, eyebrow, append-only note and a table region with labelled cells', async () => {
    mockApi(() => json({ items: [auditRow], nextCursor: null }));
    renderIn(<AuditLogPage />);
    const region = await screen.findByRole('region', { name: 'Nhật ký hoạt động' });
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Nhật ký hoạt động' })).toBeTruthy();
    expect(screen.getByText('Minh bạch trong từng thao tác')).toBeTruthy();
    expect(screen.getByRole('note').textContent).toContain(
      'chỉ được ghi nối tiếp, không thể sửa hoặc xóa',
    );
    expect(within(region).getByRole('table')).toBeTruthy();
    const cells = within(region).getAllByRole('cell');
    expect(cells.length).toBeGreaterThan(0);
    for (const cell of cells) expect(cell.getAttribute('data-label')).toBeTruthy();
    expect(screen.queryByText(/\d+ sự kiện/)).toBeNull();
  });

  it('shows a titled empty state when there is nothing', async () => {
    mockApi(() => json({ items: [], nextCursor: null }));
    renderIn(<AuditLogPage />);
    expect(
      await screen.findByRole('heading', { level: 2, name: 'Một khoảng lặng nhỏ' }),
    ).toBeTruthy();
  });

  it('keeps the 403 page without the heading', async () => {
    mockApi(() => problem(403, 'FORBIDDEN'));
    renderIn(<AuditLogPage />);
    await screen.findByText('Bạn chưa có quyền truy cập');
    expect(screen.queryByRole('heading', { name: 'Nhật ký hoạt động' })).toBeNull();
  });
});

describe('account look', () => {
  it('has one h1 and a titled card per section; phone once; decorative avatar', async () => {
    mockApi(() => json({ items: [] }));
    renderIn(<AccountPage />);
    expect(await screen.findByText('09xx xxx 111')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getByRole('heading', { level: 1, name: 'Tài khoản của tôi' })).toBeTruthy();
    for (const name of ['Thông tin', 'Đổi mật khẩu', 'Thiết bị đăng nhập']) {
      const region = screen.getByRole('region', { name });
      expect(within(region).getByRole('heading', { level: 2, name })).toBeTruthy();
    }
    expect(screen.getAllByText('09xx xxx 111')).toHaveLength(1);
    expect(within(screen.getByRole('region', { name: 'Thông tin' })).queryByRole('img')).toBeNull();
  });
});
