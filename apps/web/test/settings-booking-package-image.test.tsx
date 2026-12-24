// @vitest-environment jsdom
import { SERVICE_PACKAGE_IMAGE_MAX_BYTES } from '@spamkt/shared';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { ServicePackageDto } from '../lib/booking/package-catalog';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';
import { owner, pkgOf, services } from './helpers/package-catalog-setup';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
beforeEach(() => {
  window.history.replaceState(null, '', '#booking-setup-services');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const SLOT = 'https://storage.test/slot';
interface Over {
  pkg?: ServicePackageDto;
  upload?: () => Response;
  storage?: () => Response;
  associate?: () => Response;
  remove?: () => Response;
}

function setup(over: Over = {}) {
  let current = over.pkg ?? pkgOf(50);
  const calls = mockApi((c: Call) => {
    if (c.path === '/me') return json(owner);
    if (c.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    if (c.path === '/services') return json({ items: services });
    if (c.path === '/service-packages' && c.method === 'GET') return json({ items: [current] });
    if (c.path === '/service-packages/image-uploads')
      return (
        over.upload?.() ??
        json({
          url: SLOT,
          fields: { key: 'k' },
          uploadKey: 'up-1',
          expiresAt: '2026-12-20T00:00:00Z',
        })
      );
    if (c.path === '/slot') return over.storage?.() ?? new Response(null, { status: 204 });
    if (c.path === `/service-packages/${current.id}/image`) {
      const failed = over.associate?.();
      if (failed) return failed;
      current = {
        ...current,
        hasImage: true,
        imageUrl: 'https://cdn.test/a.png',
        version: current.version + 1,
      };
      return json(current);
    }
    if (c.path === `/service-packages/${current.id}/image/remove`) {
      const failed = over.remove?.();
      if (failed) return failed;
      current = { ...current, hasImage: false, imageUrl: null, version: current.version + 1 };
      return json(current);
    }
    if (c.path === `/service-packages/${current.id}` && c.method === 'PATCH') {
      current = { ...current, ...c.body, version: current.version + 1 } as ServicePackageDto;
      return json(current);
    }
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  return calls;
}
const imageCalls = (calls: Call[]) =>
  calls.filter((c) => c.path.includes('/image') || c.path === '/slot');

async function openEdit() {
  await screen.findByText('Gói 50');
  fireEvent.click(
    within(screen.getByText('Gói 50').closest('li')!).getByRole('button', { name: 'Sửa' }),
  );
  return screen.findByRole('dialog', { name: 'Sửa gói dịch vụ' });
}
const pick = (dialog: HTMLElement, file: File) =>
  fireEvent.change(within(dialog).getByLabelText('Tải ảnh lên'), { target: { files: [file] } });
const png = () => new File([new Uint8Array([1, 2, 3])], 'a.png', { type: 'image/png' });

describe('package image field', () => {
  it('create mode asks to save first and has no file input', async () => {
    setup();
    await screen.findByText('Gói 50');
    fireEvent.click(screen.getByRole('button', { name: 'Thêm gói' }));
    const dialog = await screen.findByRole('dialog', { name: 'Thêm gói dịch vụ' });
    expect(within(dialog).getByText('Lưu gói trước, rồi chọn Sửa để thêm ảnh.')).toBeTruthy();
    expect(within(dialog).queryByLabelText('Tải ảnh lên')).toBeNull();
  });

  it.each([
    [
      'bad type',
      () => new File([new Uint8Array([1])], 'a.gif', { type: 'image/gif' }),
      'Chọn ảnh PNG, JPEG hoặc WebP.',
    ],
    ['empty', () => new File([], 'a.png', { type: 'image/png' }), 'Ảnh rỗng hoặc vượt quá 3 MB.'],
    [
      'too big',
      () =>
        new File([new Uint8Array(SERVICE_PACKAGE_IMAGE_MAX_BYTES + 1)], 'a.png', {
          type: 'image/png',
        }),
      'Ảnh rỗng hoặc vượt quá 3 MB.',
    ],
  ])('rejects %s on the client without any request', async (_n, make, text) => {
    const calls = setup();
    const dialog = await openEdit();
    pick(dialog, make());
    expect(await within(dialog).findByText(text)).toBeTruthy();
    expect(imageCalls(calls)).toHaveLength(0);
  });

  it('uploads, stores, associates with the current version and uses the new version on save', async () => {
    const calls = setup();
    const dialog = await openEdit();
    pick(dialog, png());
    await screen.findByText('Đã lưu ảnh gói');
    expect(imageCalls(calls).map((c) => c.path)).toEqual([
      '/service-packages/image-uploads',
      '/slot',
      `/service-packages/${uid(50)}/image`,
    ]);
    expect(imageCalls(calls)[2]!.body).toEqual({ uploadKey: 'up-1', version: 2 });
    expect(await within(dialog).findByRole('img', { name: 'Gói 50' })).toBeTruthy();
    fireEvent.change(within(dialog).getByLabelText('Tên gói'), { target: { value: 'Gói mới' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')!.body).toMatchObject({ version: 3 });
  });

  it('shows an upload error and does not associate when storage fails', async () => {
    const calls = setup({ storage: () => new Response(null, { status: 500 }) });
    const dialog = await openEdit();
    pick(dialog, png());
    await within(dialog).findByText('Không tải được ảnh gói lên kho lưu trữ.');
    expect(calls.some((c) => c.path === `/service-packages/${uid(50)}/image`)).toBe(false);
  });

  it.each([
    [400, 'SERVICE_PACKAGE_IMAGE_INVALID', 'Ảnh gói không hợp lệ.'],
    [409, 'SERVICE_PACKAGE_IMAGE_NOT_UPLOADED', 'Ảnh gói chưa được tải lên xong.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền quản lý gói dịch vụ.'],
    [404, 'NOT_FOUND', 'Gói không còn hoặc ngoài phạm vi của bạn.'],
  ])('maps association error %s %s', async (status, code, text) => {
    setup({ associate: () => problem(status, code) });
    const dialog = await openEdit();
    pick(dialog, png());
    expect(await within(dialog).findByText(text)).toBeTruthy();
  });

  it('shows the form conflict with a reload button on VERSION_CONFLICT', async () => {
    setup({ associate: () => problem(409, 'VERSION_CONFLICT') });
    const dialog = await openEdit();
    pick(dialog, png());
    await waitFor(() =>
      expect(
        within(dialog).getAllByText('Gói vừa được người khác sửa. Hãy tải lại.').length,
      ).toBeGreaterThan(0),
    );
    expect(within(dialog).getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('removes the image after confirmation with the current version', async () => {
    const calls = setup({ pkg: pkgOf(50, { hasImage: true, imageUrl: 'https://cdn.test/a.png' }) });
    const dialog = await openEdit();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Gỡ ảnh' }));
    const confirm = await screen.findByRole('dialog', { name: 'Gỡ ảnh gói?' });
    fireEvent.click(within(confirm).getByRole('button', { name: 'Gỡ ảnh' }));
    await screen.findByText('Đã gỡ ảnh gói');
    expect(calls.find((c) => c.path.endsWith('/image/remove'))!.body).toEqual({ version: 2 });
  });

  it('shows no <img> when the image exists but has no preview URL', async () => {
    setup({ pkg: pkgOf(50, { hasImage: true, imageUrl: null }) });
    const dialog = await openEdit();
    expect(within(dialog).queryByRole('img')).toBeNull();
    expect(within(dialog).getByText('Gói đã có ảnh nhưng chưa xem trước được.')).toBeTruthy();
  });
});
