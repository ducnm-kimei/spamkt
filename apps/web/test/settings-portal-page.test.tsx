// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { SettingsFrame } from '../components/settings/settings-frame';
import { ME_QUERY_KEY, type Me } from '../lib/auth/use-me';
import { brandColors } from '../lib/generated/brand-colors';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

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
  packages: [],
  products: [],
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
      calls.every((c) =>
        ['/me', '/portal-settings', '/channel-accounts', '/branches', '/services'].includes(c.path),
      ),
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
    const publishedView = {
      ...view,
      branches: [
        {
          branchId: uid(2),
          name: 'Cơ sở Q1',
          published: true,
          publicPhoneE164: null,
          zaloUrl: null,
          sortOrder: 0,
          version: 1,
        },
      ],
    };
    const calls = mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/portal-settings'
          ? json(
              c.method === 'PUT'
                ? { ...view, settings: { ...view.settings, enabled: true, version: 4 } }
                : publishedView,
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

  it('shows a failed enable error only in the active surface', async () => {
    polyfillDialog();
    mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/channel-accounts'
          ? json({ items: [], nextCursor: null })
          : c.path === '/portal-settings'
            ? c.method === 'PUT'
              ? problem(500, 'INTERNAL_ERROR')
              : json(view)
            : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    fireEvent.click(await screen.findByRole('switch'));
    const dialog = await screen.findByRole('dialog', { name: 'Trang của khách sẽ trống' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn bật' }));
    const message = 'Không tải hoặc lưu được cài đặt. Vui lòng thử lại.';
    await within(dialog).findByText(message);
    expect(screen.getAllByText(message)).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(within(dialog).queryByText(message)).toBeNull();
    expect(screen.getAllByText(message)).toHaveLength(1);
  });

  it('clears a stale error when the empty-publication confirmation opens again', async () => {
    polyfillDialog();
    mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/channel-accounts'
          ? json({ items: [], nextCursor: null })
          : c.path === '/portal-settings'
            ? c.method === 'PUT'
              ? problem(500, 'INTERNAL_ERROR')
              : json(view)
            : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    fireEvent.click(await screen.findByRole('switch'));
    const dialog = await screen.findByRole('dialog', { name: 'Trang của khách sẽ trống' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn bật' }));
    const message = 'Không tải hoặc lưu được cài đặt. Vui lòng thử lại.';
    await within(dialog).findByText(message);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    fireEvent.click(screen.getByRole('switch'));
    const reopened = await screen.findByRole('dialog', { name: 'Trang của khách sẽ trống' });
    expect(within(reopened).queryByText(message)).toBeNull();
  });

  it('always enables from the confirmation even after a conflict reload enabled the app', async () => {
    polyfillDialog();
    let conflicted = false;
    const calls = mockApi((c) => {
      if (c.path === '/me') return json(owner);
      if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
      if (c.path !== '/portal-settings') return undefined;
      if (c.method === 'PUT') {
        conflicted = true;
        return problem(409, 'VERSION_CONFLICT');
      }
      return json(
        conflicted ? { ...view, settings: { ...view.settings, enabled: true, version: 4 } } : view,
      );
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.click(await screen.findByRole('switch'));
    const dialog = await screen.findByRole('dialog', { name: 'Trang của khách sẽ trống' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn bật' }));
    await waitFor(() =>
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'),
    );
    fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn bật' }));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(2));
    expect(calls.filter((c) => c.method === 'PUT')[1]?.body).toMatchObject({
      version: 4,
      enabled: true,
    });
  });

  it('asks before enabling an empty publication and permits cancel or confirmation', async () => {
    polyfillDialog();
    const calls = mockApi((c) =>
      c.path === '/me'
        ? json(owner)
        : c.path === '/portal-settings'
          ? json(
              c.method === 'PUT'
                ? { ...view, settings: { ...view.settings, enabled: true, version: 4 } }
                : view,
            )
          : undefined,
    );
    renderScreen(<PortalSettingsPage />);
    fireEvent.click(await screen.findByRole('switch'));
    const dialog = await screen.findByRole('dialog', { name: 'Trang của khách sẽ trống' });
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
    fireEvent.click(screen.getByRole('switch'));
    fireEvent.click(
      within(await screen.findByRole('dialog')).getByRole('button', { name: 'Vẫn bật' }),
    );
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({
        version: 3,
        enabled: true,
      }),
    );
    await waitFor(() =>
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'),
    );
  });
});
