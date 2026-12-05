// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ComponentType } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SettingsPage from '../app/(main)/(app)/kho/cai-dat/page';
import { INVENTORY_TABS, visibleInventoryTabs, visibleNavItems } from '../components/app/nav';
import { InventoryFrame } from '../components/inventory/inventory-frame';
import { InventoryGate } from '../components/inventory/inventory-gate';
import { WarehousesPanel } from '../components/inventory/warehouses-panel';
import { ME_QUERY_KEY, useMe, type Me } from '../lib/auth/use-me';
import { json, mockApi, ownerMe, problem, renderScreen, uid } from './helpers/api-harness';

const navigation = vi.hoisted(() => ({ path: '/kho/san-pham' }));
vi.mock('next/navigation', () => ({ usePathname: () => navigation.path }));
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const BRANCH = { ...ALL, all: false, branchIds: [uid(2)] };
const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' } }],
  permissions: { 'inventory.manage': ALL, 'inventory.view': ALL },
};
const reader: Me = { ...owner, isOwner: false, permissions: { 'inventory.view': ALL } };
const allTabs = [
  ['products', '/kho/san-pham'],
  ['norms', '/kho/dinh-muc'],
  ['stock', '/kho/ton'],
  ['documents', '/kho/phieu'],
  ['purchaseOrders', '/kho/don-dat-hang'],
  ['suppliers', '/kho/nha-cung-cap'],
  ['alerts', '/kho/canh-bao'],
  ['warehouses', '/kho/cai-dat'],
] as const;
const readerTabs = [allTabs[0], allTabs[2], allTabs[3], allTabs[6]];
const custom = (permissions: Me['permissions']): Me => ({
  ...owner,
  isOwner: false,
  memberships: [
    { branch: null, role: { id: uid(32), name: 'Quyền kho tùy chỉnh', systemKey: null } },
  ],
  permissions,
});
const cases: [string, Me, readonly (readonly [string, string])[]][] = [
  ['manage all', owner, allTabs],
  ['manage branch', custom({ 'inventory.manage': BRANCH }), allTabs],
  ['custom manage all', custom({ 'inventory.manage': ALL }), allTabs],
  [
    'mixed branches',
    custom({ 'inventory.view': BRANCH, 'inventory.manage': { ...BRANCH, branchIds: [uid(3)] } }),
    allTabs,
  ],
  ['reader', reader, readerTabs],
  ['branch reader', custom({ 'inventory.view': BRANCH }), readerTabs],
  ['none', custom({}), []],
  ['consume only', custom({ 'inventory.consume': ALL }), []],
  ['empty manage scope', custom({ 'inventory.manage': { ...BRANCH, branchIds: [] } }), []],
];
// This typed adapter forwards the future optional prop unchanged to the real panel.
const Panel: ComponentType<{ me: Me; embedded?: boolean }> = WarehousesPanel;
function CurrentFrame() {
  const me = useMe();
  return me.data ? (
    <InventoryFrame me={me.data}>
      <p>Inventory content</p>
    </InventoryFrame>
  ) : null;
}
function setup(me: () => Me = () => owner) {
  return mockApi((call) => {
    if (call.path === '/me') return json(me());
    if (call.path === '/inventory/settings')
      return json({
        autoDeductEnabled: false,
        autoDeductEnabledAt: null,
        expiryAlertDays: 30,
        requireSecondApprover: false,
        version: 0,
      });
    if (call.path === '/inventory/alerts')
      return json({
        items: [],
        nextCursor: null,
        counts: { lowStock: 0, expiring: 0, expired: 0, pendingIssues: 0 },
      });
    if (call.path.startsWith('/inventory/')) return json({ items: [], nextCursor: null });
    return undefined;
  });
}
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  navigation.path = '/kho/san-pham';
});

describe('real inventory frame navigation', () => {
  it('preserves the accepted tab keys, order, warehouse settings href and generic inventory navigation', () => {
    expect(INVENTORY_TABS.map(({ key, href }) => [key, href])).toEqual(allTabs);
    expect(
      visibleNavItems(owner, undefined, new Set(['inventory'])).find(
        (item) => item.key === 'inventory',
      )?.href,
    ).toBe('/kho');
    expect(visibleNavItems(owner).find((item) => item.key === 'inventory')).toBeUndefined();
  });

  it.each(cases)('wires the real frame to %s tabs', (_label, me, expected) => {
    setup();
    renderScreen(
      <InventoryFrame me={me}>
        <p>Inventory content</p>
      </InventoryFrame>,
    );
    expect(visibleInventoryTabs(me).map(({ key, href }) => [key, href])).toEqual(expected);
    const links = screen.queryAllByRole('link');
    expect(links.map((link) => link.getAttribute('href'))).toEqual(
      expected.map(([, href]) => href),
    );
    if (expected.length === allTabs.length)
      expect(screen.getByRole('link', { name: 'Cài đặt kho' }).getAttribute('href')).toBe(
        '/kho/cai-dat',
      );
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('updates tabs from current cached Me after grants are revoked', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    let me = owner;
    setup(() => me);
    renderScreen(<CurrentFrame />, client);
    await screen.findByRole('link', { name: 'Cài đặt kho' });
    me = reader;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    await waitFor(() =>
      expect(screen.queryAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
        readerTabs.map(([, href]) => href),
      ),
    );
    me = custom({});
    await act(async () => {
      await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    await waitFor(() => expect(screen.queryAllByRole('link')).toEqual([]));
  });

  it('marks a nested document route current and keeps links keyboard reachable in order', async () => {
    navigation.path = `/kho/phieu/${uid(70)}`;
    setup();
    renderScreen(
      <InventoryFrame me={owner}>
        <button>Page action</button>
      </InventoryFrame>,
    );
    const current = screen.getAllByRole('link').filter((link) => link.hasAttribute('aria-current'));
    expect(current).toHaveLength(1);
    expect(current[0]!.getAttribute('href')).toBe('/kho/phieu');
    expect(current[0]!.getAttribute('aria-current')).toBe('page');
    const user = userEvent.setup();
    for (const [, href] of allTabs) {
      await user.tab();
      expect(document.activeElement?.getAttribute('href')).toBe(href);
      expect(document.activeElement?.className).toMatch(/focus-visible/);
    }
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Page action' }));
    const productLink = screen.getAllByRole('link')[0]!;
    productLink.focus();
    let activated = false;
    productLink.addEventListener('click', (event) => {
      event.preventDefault();
      activated = true;
    });
    await user.keyboard('{Enter}');
    expect(activated).toBe(true);
    expect(document.activeElement).toBe(productLink);
  });

  it('contains horizontal scrolling in the tab strip and leaves page content outside it', () => {
    setup();
    renderScreen(
      <InventoryFrame me={owner}>
        <section aria-label="Page body">Nội dung kho</section>
      </InventoryFrame>,
    );
    const nav = screen.getByRole('navigation');
    expect(nav.closest('.overflow-x-auto')).toBeTruthy();
    expect(
      screen.getByRole('region', { name: 'Page body' }).closest('.overflow-x-auto'),
    ).toBeNull();
    expect(screen.getByRole('main').className).not.toMatch(/overflow-x-auto/);
  });

  it.each([false, true])(
    'renders %s embedded warehouses with exactly one outer frame',
    async (embedded) => {
      setup();
      renderScreen(
        embedded ? (
          <InventoryFrame me={owner}>
            <Panel me={owner} embedded />
          </InventoryFrame>
        ) : (
          <WarehousesPanel me={owner} />
        ),
      );
      await screen.findByText('Chưa có kho');
      expect(screen.getAllByRole('main')).toHaveLength(1);
      expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
      expect(screen.getAllByRole('navigation')).toHaveLength(1);
    },
  );

  it('renders one settings main, heading and navigation with both embedded configuration panels', async () => {
    navigation.path = '/kho/cai-dat';
    setup();
    renderScreen(<SettingsPage />);
    await screen.findByRole('button', { name: 'Cấu hình mức tối thiểu' });
    expect(screen.getAllByRole('main')).toHaveLength(1);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
    expect(screen.getAllByRole('navigation')).toHaveLength(1);
    expect(screen.getByRole('link', { name: 'Cài đặt kho' }).getAttribute('aria-current')).toBe(
      'page',
    );
  });

  it.each([
    [403, 'INVENTORY_DISABLED', /Gói hiện tại chưa có tính năng/],
    [403, 'PERMISSION_DENIED', /Bạn chưa có quyền truy cập/],
    [404, 'NOT_FOUND', /Chưa kiểm tra được quyền truy cập kho/],
  ] as const)('never exposes tabs or configuration behind %s/%s', async (status, code, message) => {
    mockApi((call) =>
      call.path === '/me'
        ? json(owner)
        : call.path === '/inventory/warehouses'
          ? problem(status, code)
          : undefined,
    );
    renderScreen(
      <InventoryGate>
        <CurrentFrame />
      </InventoryGate>,
    );
    expect(await screen.findByText(message)).toBeTruthy();
    expect(
      screen.queryAllByRole('link').filter((link) => link.getAttribute('href')?.startsWith('/kho')),
    ).toEqual([]);
    expect(screen.queryByText('Inventory content')).toBeNull();
  });
});
