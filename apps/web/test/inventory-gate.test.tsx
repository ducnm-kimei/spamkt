// @vitest-environment jsdom
import { cleanup, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InventoryFrame } from '../components/inventory/inventory-frame';
import { InventoryGate } from '../components/inventory/inventory-gate';
import type { Me } from '../lib/auth/use-me';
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
