// @vitest-environment jsdom
import { PORTAL_SETTINGS_FIELDS, type PortalSettings } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { brandColors } from '../lib/generated/brand-colors';
import { buildSettingsBody, hasChanges } from '../lib/portal/settings';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { 'portal.settings': ALL, 'channel.view': ALL, 'tenant.settings': ALL },
};
const settings: PortalSettings = {
  version: 3,
  enabled: false,
  displayName: 'Spa Hoa Mai',
  intro: null,
  primaryColor: brandColors.light.brand,
  showPrices: false,
  visitReminderText: null,
  senderChannelAccountId: uid(40),
  consentTextVersion: 'consent-v1',
  termsVersion: 'terms-v1',
  clinicalDefaultPhotosVisible: true,
  clinicalDefaultNotesVisible: false,
  logoUrl: 'https://example.test/logo',
  coverUrl: null,
};
const view = { settings, branches: [], services: [], packages: [], products: [], warnings: [] };
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
function setup(put?: (c: Call) => Response, accounts: unknown[] = []) {
  const calls = mockApi((c) => {
    if (c.path === '/me') return json(owner);
    if (c.path === '/portal-settings') return c.method === 'PUT' && put ? put(c) : json(view);
    if (c.path === '/channel-accounts') return json({ items: accounts, nextCursor: null });
    return undefined;
  });
  renderScreen(<PortalSettingsPage />);
  return calls;
}

describe('settings body', () => {
  it.each([
    [{}, false],
    [{ displayName: settings.displayName }, false],
    [{ intro: '' }, false],
    [{ visitReminderText: '' }, false],
    [{ displayName: 'New spa' }, true],
  ])('detects normalized changes for %j', (patch, changed) => {
    expect(hasChanges(settings, patch)).toBe(changed);
    const body = buildSettingsBody(settings, patch);
    expect(Object.keys(body).sort()).toEqual(['version', ...PORTAL_SETTINGS_FIELDS].sort());
    for (const field of [
      'consentTextVersion',
      'termsVersion',
      'clinicalDefaultPhotosVisible',
      'clinicalDefaultNotesVisible',
      'senderChannelAccountId',
    ] as const) {
      expect(body[field]).toBe(settings[field]);
    }
    expect(body.intro).toBeNull();
    expect(body.visitReminderText).toBeNull();
  });
});

describe('brand form', () => {
  it('sends the full strict body with only the edited brand values changed', async () => {
    const calls = setup((c) => json({ ...view, settings: { ...settings, ...c.body, version: 4 } }));
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Spa Mới' },
    });
    fireEvent.change(screen.getByLabelText('Mã màu'), {
      target: { value: brandColors.dark.brand.toUpperCase() },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        ...Object.fromEntries(PORTAL_SETTINGS_FIELDS.map((key) => [key, settings[key]])),
        version: 3,
        displayName: 'Spa Mới',
        primaryColor: brandColors.dark.brand,
      }),
    );
  });

  it('shows a conflict and refetches the current settings', async () => {
    let conflicted = false;
    const calls = mockApi((c) => {
      if (c.path === '/me') return json(owner);
      if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
      if (c.path !== '/portal-settings') return undefined;
      if (c.method === 'PUT') {
        conflicted = true;
        return problem(409, 'VERSION_CONFLICT');
      }
      return json({ ...view, settings: { ...settings, version: conflicted ? 4 : 3 } });
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Spa Mới' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText('Cài đặt vừa được người khác đổi, tải lại');
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path === '/portal-settings' && c.method === 'GET').length,
      ).toBeGreaterThan(1),
    );
    await waitFor(() =>
      expect((screen.getByLabelText('Tên hiển thị') as HTMLInputElement).value).toBe(
        settings.displayName,
      ),
    );
    expect(screen.getByText('Cài đặt vừa được người khác đổi, tải lại')).toBeTruthy();
  });

  it('shows the server color when it was darkened for contrast', async () => {
    setup(() =>
      json({
        ...view,
        settings: { ...settings, primaryColor: brandColors.light.brand, version: 4 },
        warnings: ['PRIMARY_COLOR_DARKENED'],
      }),
    );
    fireEvent.change(await screen.findByLabelText('Mã màu'), {
      target: { value: brandColors.light.surface },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect(
      await screen.findByText(
        `Màu đã được làm tối thành ${brandColors.light.brand} để chữ dễ đọc.`,
      ),
    ).toBeTruthy();
  });

  it.each([
    ['Tên hiển thị', ''],
    ['Tên hiển thị', 'a'.repeat(81)],
    ['Mã màu', '#12345'],
  ])('blocks invalid %s: %s', async (label, value) => {
    const calls = setup();
    await screen.findByLabelText('Tên hiển thị');
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
    const save = screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(calls.some((c) => c.method === 'PUT')).toBe(false);
  });

  it('lists only connected personal accounts and keeps the disconnected current account', async () => {
    setup(undefined, [
      { id: uid(41), displayName: 'Connected', kind: 'zalo_personal', sessionState: 'connected' },
      { id: uid(42), displayName: 'Offline', kind: 'zalo_personal', sessionState: 'disconnected' },
      { id: uid(43), displayName: 'OA', kind: 'zalo_oa', sessionState: 'connected' },
    ]);
    const select = await screen.findByRole('combobox', { name: 'Tài khoản gửi mã' });
    await within(select).findByRole('option', { name: 'Connected' });
    expect(within(select).queryByRole('option', { name: 'Offline' })).toBeNull();
    expect(within(select).queryByRole('option', { name: 'OA' })).toBeNull();
    expect(
      within(select).getByRole('option', { name: 'Tài khoản hiện tại (mất kết nối)' }),
    ).toBeTruthy();
  });

  it('offers a connection link when there are no eligible accounts', async () => {
    setup();
    await screen.findByLabelText('Tên hiển thị');
    const form = screen.getByLabelText('Tên hiển thị').closest('form')!;
    expect(
      (await within(form).findByRole('link', { name: 'Kết nối Zalo' })).getAttribute('href'),
    ).toBe('/cai-dat/kenh-zalo');
  });

  it('reports an invalid sender', async () => {
    setup(() => problem(422, 'PORTAL_SENDER_INVALID'));
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Spa Mới' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await screen.findByText('Tài khoản gửi mã không hợp lệ hoặc đã mất kết nối.');
  });

  it('preserves the sender when a non-owner with all scope edits the brand', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/me') return json({ ...owner, isOwner: false });
      if (c.path === '/portal-settings') return json(view);
      return undefined;
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Spa Mới' },
    });
    expect(screen.queryByRole('combobox')).toBeNull();
    expect(screen.getByText('Chỉ Chủ sở hữu chọn tài khoản gửi mã')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body.senderChannelAccountId).toBe(
        settings.senderChannelAccountId,
      ),
    );
    expect(calls.some((c) => c.path === '/channel-accounts')).toBe(false);
  });

  it('locks the colour without tenant.settings but still saves the unchanged colour', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/me')
        return json({
          ...owner,
          permissions: { 'portal.settings': ALL, 'channel.view': ALL },
        });
      if (c.path === '/portal-settings')
        return c.method === 'PUT'
          ? json({ ...view, settings: { ...settings, version: 4 } })
          : json(view);
      if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
      return undefined;
    });
    renderScreen(<PortalSettingsPage />);
    const code = (await screen.findByLabelText('Mã màu')) as HTMLInputElement;
    expect(code.disabled).toBe(true);
    expect((screen.getByLabelText('Chọn màu') as HTMLInputElement).disabled).toBe(true);
    for (const radio of screen.getAllByRole('radio')) {
      expect((radio as HTMLInputElement).disabled).toBe(true);
    }
    expect(screen.getByText('Cần quyền cài đặt spa để đổi màu thương hiệu.')).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Tên hiển thị'), { target: { value: 'Spa Mới' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({
        displayName: 'Spa Mới',
        primaryColor: settings.primaryColor,
      }),
    );
  });

  it('cancels a draft and disables saving unchanged settings', async () => {
    setup();
    const name = (await screen.findByLabelText('Tên hiển thị')) as HTMLInputElement;
    fireEvent.change(name, { target: { value: 'Unsaved' } });
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    expect(name.value).toBe(settings.displayName);
    expect(
      (screen.getByRole('button', { name: 'Lưu thay đổi' }) as HTMLButtonElement).disabled,
    ).toBe(true);
  });
});

describe('clinical visibility defaults (S13-03c)', () => {
  const PHOTOS = 'Ảnh mới: khách xem được';
  const NOTES = 'Ghi chú mới: khách xem được';
  const allBody = Object.fromEntries(PORTAL_SETTINGS_FIELDS.map((key) => [key, settings[key]]));

  it('the owner sees both switches with the stored values and changes only the one toggled', async () => {
    const calls = setup((c) => json({ ...view, settings: { ...settings, ...c.body, version: 4 } }));
    const photos = (await screen.findByLabelText(PHOTOS)) as HTMLInputElement;
    const notes = screen.getByLabelText(NOTES) as HTMLInputElement;
    expect(photos.checked).toBe(true);
    expect(notes.checked).toBe(false);
    fireEvent.click(notes);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toEqual({
        ...allBody,
        version: 3,
        clinicalDefaultNotesVisible: true,
      }),
    );
  });

  it('a non-owner sees no switch, only the stored values as text, and the PUT keeps them', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/me') return json({ ...owner, isOwner: false });
      if (c.path === '/portal-settings') return json(view);
      return undefined;
    });
    renderScreen(<PortalSettingsPage />);
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Spa Mới' },
    });
    expect(screen.queryByLabelText(PHOTOS)).toBeNull();
    expect(screen.queryByLabelText(NOTES)).toBeNull();
    expect(
      screen.getByText(
        'Chỉ Chủ sở hữu đổi mặc định hiển thị với khách. Hiện tại: ảnh mới khách xem được, ghi chú mới chỉ nội bộ.',
      ),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    await waitFor(() =>
      expect(calls.find((c) => c.method === 'PUT')?.body).toMatchObject({
        clinicalDefaultPhotosVisible: true,
        clinicalDefaultNotesVisible: false,
      }),
    );
  });

  it('without portal.settings all scope the switches are disabled', async () => {
    mockApi((c) => {
      if (c.path === '/me')
        return json({
          ...owner,
          permissions: {
            ...owner.permissions,
            'portal.settings': { all: false, branchIds: [uid(2)], assigned: false, own: false },
          },
        });
      if (c.path === '/portal-settings') return json(view);
      return undefined;
    });
    renderScreen(<PortalSettingsPage />);
    expect(((await screen.findByLabelText(PHOTOS)) as HTMLInputElement).disabled).toBe(true);
    expect((screen.getByLabelText(NOTES) as HTMLInputElement).disabled).toBe(true);
  });
});
