// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { SettingsFrame } from '../components/settings/settings-frame';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
import { brandColors } from '../lib/generated/brand-colors';
import { json, managerMe, mockApi, ownerMe, problem, renderScreen } from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner: Me = {
  ...ownerMe,
  memberships: ownerMe.memberships.map((membership) => ({
    ...membership,
    role: { ...membership.role, systemKey: 'owner' as const },
  })),
  permissions: { 'portal.settings': ALL, 'channel.view': ALL },
};
const view = {
  settings: {
    version: 3,
    enabled: false,
    displayName: 'Spa Hoa Mai',
    intro: null,
    primaryColor: brandColors.light.brand,
    showPrices: false,
    visitReminderText: null,
    senderChannelAccountId: null,
    consentTextVersion: null,
    termsVersion: null,
    clinicalDefaultPhotosVisible: true,
    clinicalDefaultNotesVisible: false,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  services: [],
  warnings: [],
};
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('customer app settings page', () => {
  it('forbids missing permission without probing portal settings', async () => {
    const calls = mockApi((c) => (c.path === '/me' ? json(managerMe) : undefined));
    renderScreen(<PortalSettingsPage />);
    await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
    expect(calls.some((c) => c.path === '/portal-settings')).toBe(false);
  });

  it('explains the plan gate and hides the tab', async () => {
    mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/portal-settings'
          ? problem(403, 'PORTAL_DISABLED')
          : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    await screen.findByText('Gói của spa chưa có App khách hàng.');
    const nav = screen.getByRole('navigation', { name: 'Mục cài đặt' });
    expect(within(nav).queryByRole('link', { name: 'App khách hàng' })).toBeNull();
  });

  it('shows the owner tab, public link, toggle and sender and copies the link', async () => {
    const publicLink = `${window.location.origin}/khach/`;
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const calls = mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/portal-settings'
          ? json(view)
          : c.path === '/channel-accounts'
            ? json({ items: [], nextCursor: null })
            : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    await screen.findByLabelText('Tên hiển thị');
    expect(screen.getByRole('link', { name: 'App khách hàng' })).toBeTruthy();
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('link', { name: 'Mở app' }).getAttribute('href')).toBe(publicLink);
    expect(screen.getByRole('combobox', { name: 'Tài khoản gửi mã' })).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Sao chép' }));
    await screen.findByText('Đã sao chép liên kết');
    expect(writeText).toHaveBeenCalledWith(publicLink);
    expect(
      calls.every((c) => ['/me', '/portal-settings', '/channel-accounts'].includes(c.path)),
    ).toBe(true);
  });

  it('keeps branch-scoped settings read-only and does not load sender accounts', async () => {
    const manager = {
      ...managerMe,
      permissions: {
        'portal.settings': { ...ALL, all: false, branchIds: managerMe.branches.map((b) => b.id) },
      },
    };
    const calls = mockApi((c) =>
      c.path === '/me' ? json(manager) : c.path === '/portal-settings' ? json(view) : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    const name = await screen.findByLabelText('Tên hiển thị');
    expect((name as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByRole('switch').getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(calls.some((c) => c.path === '/channel-accounts')).toBe(false);
  });

  it('forbids the page after permission is revoked on refetch', async () => {
    let me: Me = owner;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    mockApi((c) =>
      c.path === '/me'
        ? json(me)
        : c.path === '/portal-settings'
          ? json(view)
          : c.path === '/channel-accounts'
            ? json({ items: [], nextCursor: null })
            : undefined,
    );
    renderScreen(<PortalSettingsPage />, client);
    await screen.findByLabelText('Tên hiển thị');
    me = { ...owner, permissions: {} };
    await client.invalidateQueries({ queryKey: ME_QUERY_KEY });
    await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' });
    expect(screen.queryByLabelText('Tên hiển thị')).toBeNull();
  });

  it.each([204, 500])('hides the frame tab for an invalid probe (%s)', async (status) => {
    const calls = mockApi((c) =>
      c.path === '/portal-settings'
        ? status === 204
          ? new Response(null, { status })
          : problem(status, 'INTERNAL_ERROR')
        : undefined,
    );
    renderScreen(
      <SettingsFrame me={owner} current="/cai-dat">
        <p>Body</p>
      </SettingsFrame>,
    );
    await waitFor(() => expect(calls.some((c) => c.path === '/portal-settings')).toBe(true));
    expect(screen.queryByRole('link', { name: 'App khách hàng' })).toBeNull();
  });

  it('saves the switch independently of a dirty brand draft', async () => {
    const calls = mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/portal-settings'
          ? json(
              c.method === 'PUT'
                ? { ...view, settings: { ...view.settings, enabled: true, version: 4 } }
                : view,
            )
          : c.path === '/channel-accounts'
            ? json({ items: [], nextCursor: null })
            : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Unsaved' },
    });
    fireEvent.click(screen.getByRole('switch'));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({
        enabled: true,
        displayName: 'Spa Hoa Mai',
        version: 3,
      }),
    );
  });
});
