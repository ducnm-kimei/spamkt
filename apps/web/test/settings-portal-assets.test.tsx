// @vitest-environment jsdom
import { PORTAL_ASSET_MAX_BYTES, type PortalSettings } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { brandColors } from '../lib/generated/brand-colors';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  type Call,
} from './helpers/api-harness';

const all = { all: true, branchIds: [], assigned: false, own: false };
const owner = { ...ownerMe, permissions: { 'portal.settings': all } };
const settings: PortalSettings = {
  version: 3,
  enabled: false,
  displayName: 'Spa',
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
};
const slot = {
  url: 'https://storage.test/upload',
  fields: { key: 'asset' },
  uploadKey: 'ticket',
  expiresAt: '2026-12-09T00:00:00Z',
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(
  options: {
    version?: number;
    branch?: boolean;
    storageStatus?: number;
    error?: Response;
    logoUrl?: string;
  } = {},
) {
  polyfillDialog();
  let current = { ...settings, version: options.version ?? 3, logoUrl: options.logoUrl ?? null };
  const order: string[] = [];
  const calls = mockApi((c: Call) => {
    if (c.path === '/me')
      return json(
        options.branch
          ? {
              ...managerMe,
              permissions: {
                'portal.settings': {
                  ...all,
                  all: false,
                  branchIds: managerMe.branches.map((b) => b.id),
                },
              },
            }
          : owner,
      );
    if (c.path === '/portal-settings')
      return json({
        settings: current,
        branches: [],
        services: [],
        packages: [],
        products: [],
        warnings: [],
      });
    if (c.path === '/portal-settings/asset-uploads') {
      order.push(c.path);
      return json(slot);
    }
    if (c.path === '/portal-settings/assets' || c.path === '/portal-settings/assets/remove') {
      order.push(c.path);
      if (options.error) return options.error;
      current = {
        ...current,
        version: current.version + 1,
        logoUrl: c.path.endsWith('/remove') ? null : 'https://storage.test/logo',
      };
      return json({
        settings: current,
        branches: [],
        services: [],
        packages: [],
        products: [],
        warnings: [],
      });
    }
    return undefined;
  });
  const apiFetch = globalThis.fetch;
  const storage = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    order.push(slot.url);
    const form = init?.body as FormData;
    expect(Array.from(form.keys())).toEqual(['key', 'file']);
    expect(form.get('file')).toBeInstanceOf(File);
    return new Response(null, { status: options.storageStatus ?? 204 });
  });
  vi.stubGlobal(
    'fetch',
    vi.fn((input: RequestInfo | URL, init?: RequestInit) =>
      String(input) === slot.url ? storage(input, init) : apiFetch(input, init),
    ),
  );
  renderScreen(<PortalSettingsPage />);
  return { calls, storage, order };
}

async function choose(file: File) {
  const logo = await screen.findByRole('region', { name: 'Logo' });
  fireEvent.change(within(logo).getByLabelText('Tải lên'), { target: { files: [file] } });
  return logo;
}

describe('portal assets', () => {
  it.each([
    [new File(['x'], 'logo.gif', { type: 'image/gif' }), 'Chọn ảnh PNG, JPEG hoặc WebP.'],
    [
      new File([new Uint8Array(3 * 1024 * 1024)], 'logo.png', { type: 'image/png' }),
      'Ảnh rỗng hoặc vượt quá dung lượng cho phép.',
    ],
    [
      new File([], 'logo.png', { type: 'image/png' }),
      'Ảnh rỗng hoặc vượt quá dung lượng cho phép.',
    ],
  ])('rejects invalid file %s before any upload', async (file, message) => {
    const { calls, storage } = setup();
    await choose(file);
    await screen.findByText(message);
    expect(calls.some((c) => c.path.includes('/asset'))).toBe(false);
    expect(storage).not.toHaveBeenCalled();
  });

  it('uploads in order with the saved version and preserves an unsaved name', async () => {
    const { calls, order } = setup();
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Draft spa' },
    });
    const logo = await choose(new File(['x'], 'logo.png', { type: 'image/png' }));
    await within(logo).findByRole('img', { name: 'Logo' });
    expect(order).toEqual(['/portal-settings/asset-uploads', slot.url, '/portal-settings/assets']);
    expect(calls.find((c) => c.path === '/portal-settings/asset-uploads')?.body).toEqual({
      kind: 'logo',
      contentType: 'image/png',
    });
    expect(calls.find((c) => c.path === '/portal-settings/assets')?.body).toEqual({
      kind: 'logo',
      uploadKey: slot.uploadKey,
      version: 3,
    });
    expect((screen.getByLabelText('Tên hiển thị') as HTMLInputElement).value).toBe('Draft spa');
    expect(within(logo).getByRole('img').getAttribute('src')).toBe('https://storage.test/logo');
    fireEvent.click(within(logo).getByRole('button', { name: 'Gỡ' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Gỡ' }));
    await waitFor(() => expect(within(logo).queryByRole('img')).toBeNull());
    expect(calls.find((c) => c.path.endsWith('/assets/remove'))?.body).toEqual({
      kind: 'logo',
      version: 4,
    });
    expect((screen.getByLabelText('Tên hiển thị') as HTMLInputElement).value).toBe('Draft spa');
  });

  it('reports a storage failure without associating the asset', async () => {
    const { calls } = setup({ storageStatus: 500 });
    await choose(new File(['x'], 'logo.png', { type: 'image/png' }));
    await screen.findByText('Không tải được ảnh. Vui lòng thử lại.');
    expect(calls.some((c) => c.path === '/portal-settings/assets')).toBe(false);
  });

  it('reloads settings and resets drafts after an asset version conflict', async () => {
    const { calls } = setup({ error: problem(409, 'VERSION_CONFLICT') });
    fireEvent.change(await screen.findByLabelText('Tên hiển thị'), {
      target: { value: 'Unsaved' },
    });
    await choose(new File(['x'], 'logo.png', { type: 'image/png' }));
    await screen.findByText('Cài đặt vừa được người khác đổi, tải lại');
    await waitFor(() =>
      expect((screen.getByLabelText('Tên hiển thị') as HTMLInputElement).value).toBe('Spa'),
    );
    expect(
      calls.filter((c) => c.path === '/portal-settings' && c.method === 'GET').length,
    ).toBeGreaterThan(1);
  });

  it.each([
    [422, 'PORTAL_ASSET_INVALID', 'Ảnh không hợp lệ. Vui lòng chọn ảnh khác.'],
    [409, 'PORTAL_SETTINGS_NOT_SAVED', 'Lưu cài đặt trước khi tải ảnh'],
    [409, 'PORTAL_ASSET_NOT_UPLOADED', 'Không tải được ảnh. Vui lòng thử lại.'],
  ])('reports API error %s %s', async (status, code, message) => {
    setup({ error: problem(status, code) });
    await choose(new File(['x'], 'logo.png', { type: 'image/png' }));
    await screen.findByText(message);
  });

  it('disables uploading until settings have been saved', async () => {
    setup({ version: 0 });
    const logo = await screen.findByRole('region', { name: 'Logo' });
    expect(
      (within(logo).getByRole('button', { name: 'Tải lên' }) as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(screen.getByText('Lưu cài đặt trước khi tải ảnh')).toBeTruthy();
  });

  it('shows assets read-only for branch scope', async () => {
    setup({ branch: true, logoUrl: 'https://storage.test/logo' });
    const logo = await screen.findByRole('region', { name: 'Logo' });
    expect(within(logo).getByRole('img')).toBeTruthy();
    expect(within(logo).queryByRole('button')).toBeNull();
  });

  it('accepts a cover at its distinct size limit', async () => {
    const { calls } = setup();
    const cover = await screen.findByRole('region', { name: 'Ảnh bìa' });
    fireEvent.change(within(cover).getByLabelText('Tải lên'), {
      target: {
        files: [
          new File([new Uint8Array(PORTAL_ASSET_MAX_BYTES.cover)], 'cover.webp', {
            type: 'image/webp',
          }),
        ],
      },
    });
    await waitFor(() =>
      expect(calls.find((c) => c.path === '/portal-settings/assets')?.body.kind).toBe('cover'),
    );
  });
});
