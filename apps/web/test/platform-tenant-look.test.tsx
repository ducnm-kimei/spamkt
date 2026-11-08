// @vitest-environment jsdom
// S3-00e2: the tenant list, create and detail pages after the demo `Admin` (#/admin). A scripted
// fetch plays the platform API. The figures read only subscription counters and the existing
// channel health overview; the table has no plan or suspend control (C-10).
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { TenantCreate } from '../components/platform/tenant-create';
import { TenantDetail } from '../components/platform/tenant-detail';
import { TenantList } from '../components/platform/tenant-list';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const PLAN = { planId: uid(90), planCode: 'chuoi-5' };
const sub = (over: Record<string, unknown> = {}) => ({
  ...PLAN,
  branchQuota: 5,
  userQuota: 30,
  usedBranches: 3,
  usedUsers: 21,
  ...over,
});
const tenant = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(40 + n),
  slug: `spa${n}`,
  name: `Spa ${n}`,
  status: 'active',
  defaultHostname: `spa${n}.spa.localhost`,
  subscription: sub(),
  createdAt: '2026-10-01T00:00:00.000Z',
  ...over,
});
// 2 active, 1 suspended; used branches 3 + 6 + none = 9.
const THREE = [
  tenant(1),
  tenant(2, { status: 'suspended', subscription: sub({ usedBranches: 6, branchQuota: 5 }) }),
  tenant(3, { subscription: null }),
];
const page = (items: unknown[], nextCursor: string | null = null) => ({ items, nextCursor });
const zero = {
  qr_required: 0,
  connecting: 0,
  connected: 0,
  disconnected: 0,
  taken_over: 0,
  blocked: 0,
};
const HEALTH = {
  asOf: '2026-11-07T02:42:00.000Z',
  overview: {
    total: 236,
    byState: { ...zero, connected: 212, qr_required: 24 },
    drops24h: 3,
    unconfirmed: 5,
  },
  items: [],
  nextCursor: null,
};

function listRoutes({
  nextCursor = null,
  health = () => json(HEALTH),
}: { nextCursor?: string | null; health?: () => Response } = {}) {
  return (c: Call) => {
    if (c.path === '/platform/tenants') return json(page(THREE, nextCursor));
    if (c.path === '/platform/channel-health') return health();
    return undefined;
  };
}
const figure = (name: string) => {
  const list = screen.getByRole('list', { name: 'Số liệu nền tảng' });
  const item = within(list)
    .getAllByRole('listitem')
    .find((li) => li.textContent?.includes(name));
  expect(item).toBeTruthy();
  return item as HTMLElement;
};

describe('tenant list look', () => {
  it('has the demo heading, three platform figures and one stacked table', async () => {
    const calls = mockApi(listRoutes());
    renderScreen(<TenantList />);
    const table = await screen.findByRole('table', { name: 'Danh sách tenant' });
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]?.textContent).toBe('Không gian Super Admin');
    expect(screen.getByRole('heading', { level: 2, name: 'Tenant trên nền tảng' })).toBeTruthy();

    const figures = screen.getByRole('list', { name: 'Số liệu nền tảng' });
    expect(within(figures).getAllByRole('listitem')).toHaveLength(3);
    await waitFor(() => expect(figure('Tenant hoạt động').textContent).toContain('2'));
    expect(figure('Tenant hoạt động').textContent).toContain('1 tạm ngưng · 3 tenant');
    expect(figure('Tổng cơ sở').textContent).toContain('9');
    expect(figure('Tổng cơ sở').textContent).toContain('Theo bộ đếm gói cước');
    await waitFor(() =>
      expect(figure('Sức khỏe Zalo').textContent).toContain('207/236 phiên ổn định'),
    );
    expect(
      within(figure('Sức khỏe Zalo'))
        .getByRole('link', { name: 'Xem sức khỏe phiên' })
        .getAttribute('href'),
    ).toBe('/quan-tri/kenh-zalo');

    const cells = within(table).getAllByRole('cell');
    expect(cells.length).toBeGreaterThan(0);
    for (const cell of cells) expect(cell.getAttribute('data-label')).toBeTruthy();
    expect(screen.getAllByRole('table', { name: 'Danh sách tenant' })).toHaveLength(1);
    expect(screen.queryByRole('list', { name: 'Danh sách tenant' })).toBeNull();
    expect(within(table).getByText('Vượt hạn mức')).toBeTruthy();
    expect(within(table).getByText('spa1 · Tạo 1/10/26')).toBeTruthy();
    // C-10: no plan change or suspend action inside the table.
    expect(within(table).queryByRole('combobox', { name: /^Gói của/ })).toBeNull();
    expect(screen.queryByRole('combobox', { name: /^Gói của/ })).toBeNull();
    expect(within(table).queryByRole('button', { name: 'Tạm ngưng' })).toBeNull();
    // The figures share the unfiltered list query: one first-page request.
    expect(
      calls.filter(
        (c) => c.method === 'GET' && c.path === '/platform/tenants' && !c.search.includes('cursor'),
      ),
    ).toHaveLength(1);
  });

  it('says "at least" while more pages exist, never a platform total', async () => {
    mockApi(listRoutes({ nextCursor: 'c1' }));
    renderScreen(<TenantList />);
    await screen.findByRole('table', { name: 'Danh sách tenant' });
    await waitFor(() => expect(figure('Tenant hoạt động').textContent).toContain('Ít nhất 2'));
    expect(figure('Tenant hoạt động').textContent).toContain('Đếm trên 3 tenant đã tải.');
    expect(figure('Tổng cơ sở').textContent).toContain('Ít nhất 9');
    expect(figure('Tổng cơ sở').textContent).toContain('Đếm trên 3 tenant đã tải.');
  });

  it('shows a dash for the Zalo figure when health fails, without an alert', async () => {
    mockApi(listRoutes({ health: () => problem(503, 'SERVICE_UNAVAILABLE') }));
    renderScreen(<TenantList />);
    await screen.findByRole('table', { name: 'Danh sách tenant' });
    await waitFor(() => expect(figure('Tenant hoạt động').textContent).toContain('2'));
    expect(figure('Sức khỏe Zalo').textContent).toContain('—');
    expect(figure('Sức khỏe Zalo').textContent).not.toContain('phiên ổn định');
    expect(within(figure('Sức khỏe Zalo')).queryByRole('button')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('tenant create look', () => {
  it('has one page heading, three cards of fields and a 44 px plan select', async () => {
    mockApi((c) => (c.path === '/platform/plans' ? json({ items: [] }) : undefined));
    renderScreen(<TenantCreate />);
    const h1 = screen.getAllByRole('heading', { level: 1 });
    expect(h1).toHaveLength(1);
    expect(h1[0]?.textContent).toBe('Tạo tenant mới');
    for (const name of ['Spa', 'Cơ sở đầu tiên', 'Chủ sở hữu']) {
      const group = screen.getByRole('group', { name });
      expect(group.closest('[data-slot="card"]')).toBeTruthy();
    }
    expect(screen.getByLabelText(/^Gói/).className).toContain('h-11');
  });
});

describe('tenant detail look', () => {
  const ID = uid(60);
  const detail = {
    id: ID,
    slug: 'hoamai',
    name: 'Spa Hoa Mai',
    status: 'active',
    defaultHostname: 'hoamai.spa-co.shop',
    subscription: sub(),
    createdAt: '2026-10-01T00:00:00.000Z',
    warnings: [],
    domains: [
      {
        id: uid(61),
        hostname: 'hoamai.spa-co.shop',
        isDefault: true,
        createdAt: '2026-10-01T00:00:00.000Z',
      },
    ],
  };

  it('puts each section in a named card with its own heading and keeps the suspend dialog', async () => {
    mockApi((c) => {
      if (c.path === `/platform/tenants/${ID}`) return json(detail);
      if (c.path === '/platform/plans') return json({ items: [] });
      return undefined;
    });
    renderScreen(<TenantDetail id={ID} />);
    const h1 = await screen.findByRole('heading', { level: 1, name: /Spa Hoa Mai/ });
    expect(within(h1).getByText('Hoạt động')).toBeTruthy();
    for (const name of ['Gói và hạn mức', 'Tên miền', 'Chủ sở hữu']) {
      const region = screen.getByRole('region', { name });
      expect(region.getAttribute('data-slot')).toBe('card');
      expect(within(region).getByRole('heading', { level: 2, name })).toBeTruthy();
    }
    await userEvent.click(screen.getByRole('button', { name: 'Tạm ngưng' }));
    expect(await screen.findByRole('dialog', { name: 'Tạm ngưng tenant?' })).toBeTruthy();
  });
});
