// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InventoryFrame } from '../components/inventory/inventory-frame';
import { InventoryGate } from '../components/inventory/inventory-gate';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
import { json, mockApi, ownerMe, problem, renderScreen } from './helpers/api-harness';

vi.mock('next/navigation', () => ({ usePathname: () => '/kho/san-pham' }));

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const inventoryMe: Me = {
  ...ownerMe,
  memberships: [
    {
      branch: null,
      role: { ...ownerMe.memberships[0]!.role, systemKey: 'owner' },
    },
  ],
  permissions: { ...ownerMe.permissions, 'inventory.view': ALL },
};
const noInventoryMe: Me = { ...inventoryMe, permissions: {} };
const frame = (me: Me) => (
  <InventoryFrame me={me}>
    <p>Danh mục sản phẩm</p>
  </InventoryFrame>
);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('inventory configuration gate integration', () => {
  it.each([
    ['consume only', { 'inventory.consume': ALL }],
    ['no grants', {}],
    ['revoked manage', { 'inventory.manage': { ...ALL, all: false } }],
  ] satisfies [string, Me['permissions']][])(
    'does not probe or show configuration for %s',
    async (_name, permissions) => {
      const me: Me = { ...inventoryMe, isOwner: false, permissions };
      const calls = mockApi((call) => (call.path === '/me' ? json(me) : undefined));
      renderScreen(<InventoryGate>{frame(me)}</InventoryGate>);
      await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
      expect(
        screen
          .queryAllByRole('link')
          .filter((link) => link.getAttribute('href')?.startsWith('/kho')),
      ).toEqual([]);
      expect(calls.filter((call) => call.path.startsWith('/inventory/'))).toEqual([]);
    },
  );

  it('withdraws an open configuration frame after current Me loses inventory access', async () => {
    let me = inventoryMe;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = mockApi((call) =>
      call.path === '/me'
        ? json(me)
        : call.path === '/inventory/warehouses'
          ? json({ items: [], nextCursor: null })
          : undefined,
    );
    renderScreen(<InventoryGate>{frame(inventoryMe)}</InventoryGate>, client);
    await screen.findByText('Danh mục sản phẩm');
    me = noInventoryMe;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    });
    await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
    expect(screen.queryByText('Danh mục sản phẩm')).toBeNull();
    expect(
      screen.queryAllByRole('link').filter((link) => link.getAttribute('href')?.startsWith('/kho')),
    ).toEqual([]);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });

  it('keeps package denial separate from permission denial and clears it on an explicit retry', async () => {
    let enabled = false;
    const calls = mockApi((call) =>
      call.path === '/me'
        ? json(inventoryMe)
        : call.path === '/inventory/warehouses'
          ? enabled
            ? json({ items: [], nextCursor: null })
            : problem(403, 'INVENTORY_DISABLED')
          : undefined,
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<InventoryGate>{frame(inventoryMe)}</InventoryGate>, client);
    await screen.findByText(/Gói hiện tại chưa có tính năng/);
    expect(screen.queryByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeNull();
    enabled = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: ['inventory', 'availability'] });
    });
    await waitFor(() => expect(screen.getByText('Danh mục sản phẩm')).toBeTruthy());
    expect(calls.filter((call) => call.path === '/inventory/warehouses').length).toBeGreaterThan(1);
    expect(calls.every((call) => call.method === 'GET')).toBe(true);
  });
});

describe('inventory gate', () => {
  it('shows the inventory frame and its allowed tab after a successful feature probe', async () => {
    const calls = mockApi((call) => {
      if (call.path === '/me') return json(inventoryMe);
      if (call.path === '/inventory/warehouses') return json({ items: [], nextCursor: null });
      return undefined;
    });

    renderScreen(<InventoryGate>{frame(inventoryMe)}</InventoryGate>);

    expect(await screen.findByText('Danh mục sản phẩm')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Sản phẩm' }).getAttribute('href')).toBe(
      '/kho/san-pham',
    );
    expect(calls.find((call) => call.path === '/inventory/warehouses')?.search).toBe('?limit=1');
  });

  it('shows the plan notice for INVENTORY_DISABLED', async () => {
    mockApi((call) => {
      if (call.path === '/me') return json(inventoryMe);
      if (call.path === '/inventory/warehouses') return problem(403, 'INVENTORY_DISABLED');
      return undefined;
    });

    renderScreen(<InventoryGate>{frame(inventoryMe)}</InventoryGate>);

    expect(await screen.findByText(/Gói hiện tại chưa có tính năng Sản phẩm & kho/)).toBeTruthy();
    expect(screen.queryByText('Danh mục sản phẩm')).toBeNull();
  });

  it('shows the 403 page for a permission-denied feature probe', async () => {
    mockApi((call) => {
      if (call.path === '/me') return json(inventoryMe);
      if (call.path === '/inventory/warehouses') return problem(403, 'PERMISSION_DENIED');
      return undefined;
    });

    renderScreen(<InventoryGate>{frame(inventoryMe)}</InventoryGate>);

    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(screen.queryByText('Danh mục sản phẩm')).toBeNull();
  });

  it('shows a retry notice, not the 403 page, for a transient probe failure', async () => {
    mockApi((call) => {
      if (call.path === '/me') return json(inventoryMe);
      if (call.path === '/inventory/warehouses') return problem(500, 'INTERNAL_ERROR');
      return undefined;
    });

    renderScreen(<InventoryGate>{frame(inventoryMe)}</InventoryGate>);

    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeNull();
    expect(screen.queryByText('Danh mục sản phẩm')).toBeNull();
  });

  it('denies users without inventory view or manage without probing the API or showing tabs', async () => {
    const calls = mockApi((call) => (call.path === '/me' ? json(noInventoryMe) : undefined));

    renderScreen(<InventoryGate>{frame(noInventoryMe)}</InventoryGate>);

    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Sản phẩm' })).toBeNull();
    expect(calls.some((call) => call.path === '/inventory/warehouses')).toBe(false);
  });
});
