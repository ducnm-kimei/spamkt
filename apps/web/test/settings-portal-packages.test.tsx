// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PortalSettingsPage } from '../components/settings/portal/portal-settings-page';
import { brandColors } from '../lib/generated/brand-colors';
import { PORTAL_KEYS, type PortalView } from '../lib/portal/settings';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const pkg = {
  packageId: uid(20),
  name: 'Liệu trình trẻ hóa',
  itemCount: 2,
  blockedByArchivedService: false,
  publicDescription: null,
  published: false,
  sortOrder: 0,
  version: 4,
};
const service = {
  serviceId: uid(10),
  name: 'Trị nám',
  category: null,
  publicDescription: null,
  published: false,
  sortOrder: 0,
  version: 5,
};
const view: PortalView = {
  settings: {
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
  },
  branches: [],
  services: [service],
  packages: [pkg],
  products: [],
  warnings: [],
} as PortalView;
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup(
  options: {
    manager?: boolean;
    denied?: boolean;
    initial?: PortalView;
    failure?: [number, string];
    refreshed?: PortalView;
  } = {},
) {
  polyfillDialog();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let current: PortalView = structuredClone(options.initial ?? view);
  let failed = false;
  const calls = mockApi((c: Call) => {
    if (c.path === '/me')
      return json({
        ...(options.manager ? managerMe : ownerMe),
        permissions: options.denied
          ? {}
          : {
              'portal.settings': {
                all: !options.manager,
                branchIds: [uid(2)],
                assigned: false,
                own: false,
              },
            },
      });
    if (c.path === '/channel-accounts') return json({ items: [], nextCursor: null });
    if (c.path === '/branches') return json({ items: [], nextCursor: null });
    if (c.path === '/services') return json({ items: [] });
    if (c.method === 'PUT') {
      if (options.failure) {
        failed = true;
        return problem(...options.failure);
      }
      const body = { ...(c.body as Record<string, unknown>) };
      delete body.packageId;
      current = {
        ...current,
        packages: [{ ...current.packages[0]!, ...body, version: 5 }],
      } as PortalView;
      return json(current);
    }
    if (c.path === '/portal-settings')
      return json(failed && options.refreshed ? options.refreshed : current);
    return undefined;
  });
  renderScreen(<PortalSettingsPage />, client);
  return { calls, client };
}
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
const row = () => screen.findByRole('group', { name: 'Liệu trình trẻ hóa' });

describe('portal packages panel', () => {
  it('owner: publish via dialog, then unpublish, order and description send exact bodies', async () => {
    const { calls, client } = setup();
    let r = within(await row());
    fireEvent.click(r.getByRole('checkbox'));
    const dialog = await screen.findByRole('dialog', { name: 'Mô tả công khai' });
    fireEvent.change(within(dialog).getByLabelText('Mô tả công khai'), {
      target: { value: 'Trẻ hóa da' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Lưu và công khai' }));
    await screen.findByText('Đã lưu gói');
    expect(puts(calls)[0]).toMatchObject({
      path: `/portal-settings/packages/${uid(20)}`,
      body: { version: 4, published: true, publicDescription: 'Trẻ hóa da', sortOrder: 0 },
    });
    expect(Object.keys(puts(calls)[0]!.body).sort()).toEqual([
      'publicDescription',
      'published',
      'sortOrder',
      'version',
    ]);
    expect(client.getQueryData<PortalView>(PORTAL_KEYS.view)?.packages[0]?.version).toBe(5);

    r = within(await row());
    fireEvent.click(r.getByRole('checkbox'));
    fireEvent.change(r.getByLabelText('Thứ tự'), { target: { value: '7' } });
    fireEvent.click(r.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(2));
    expect(puts(calls)[1]!.body).toEqual({
      version: 5,
      published: false,
      publicDescription: 'Trẻ hóa da',
      sortOrder: 7,
    });

    fireEvent.click(r.getByRole('button', { name: 'Sửa' }));
    const edit = await screen.findByRole('dialog', { name: 'Mô tả công khai' });
    fireEvent.change(within(edit).getByLabelText('Mô tả công khai'), { target: { value: 'Mới' } });
    fireEvent.click(within(edit).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(3));
    expect(puts(calls)[2]!.body).toMatchObject({ publicDescription: 'Mới', sortOrder: 7 });
  });

  it('manager with branch scope sees read-only packages and sends nothing', async () => {
    const { calls } = setup({ manager: true });
    const r = within(await row());
    expect(r.queryByRole('checkbox')).toBeNull();
    expect(r.queryByRole('button')).toBeNull();
    expect(
      screen.getByText('Bạn chỉ có quyền xem gói dịch vụ. Cần quyền toàn spa để thay đổi.'),
    ).toBeTruthy();
    expect(puts(calls)).toHaveLength(0);
  });

  it('without portal.settings shows the forbidden page and never calls the portal API', async () => {
    const { calls } = setup({ denied: true });
    await screen.findByText('Bạn chưa có quyền truy cập');
    expect(calls.some((c) => c.path.startsWith('/portal-settings'))).toBe(false);
  });

  it('shows the blocked warning', async () => {
    setup({
      initial: { ...view, packages: [{ ...pkg, blockedByArchivedService: true }] } as PortalView,
    });
    const r = within(await row());
    expect(r.getByText(/dịch vụ đã lưu trữ/)).toBeTruthy();
  });

  it('PUT 403 shows the forbidden text', async () => {
    setup({ failure: [403, 'PERMISSION_DENIED'] });
    const r = within(await row());
    fireEvent.change(r.getByLabelText('Thứ tự'), { target: { value: '3' } });
    fireEvent.click(r.getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Bạn không có quyền thay đổi cài đặt này.')).toBeTruthy();
  });

  it('404 shows "gone" and refetches the view', async () => {
    const { calls } = setup({
      failure: [404, 'NOT_FOUND'],
      refreshed: { ...view, packages: [] } as PortalView,
    });
    const r = within(await row());
    fireEvent.change(r.getByLabelText('Thứ tự'), { target: { value: '3' } });
    fireEvent.click(r.getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Gói không còn');
    expect(
      calls.filter((c) => c.method === 'GET' && c.path === '/portal-settings').length,
    ).toBeGreaterThan(1);
  });

  it('409 VERSION_CONFLICT refetches and does not resend', async () => {
    const { calls } = setup({ failure: [409, 'VERSION_CONFLICT'] });
    const r = within(await row());
    fireEvent.change(r.getByLabelText('Thứ tự'), { target: { value: '3' } });
    fireEvent.click(r.getByRole('button', { name: 'Lưu' }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && c.path === '/portal-settings').length,
      ).toBeGreaterThan(1),
    );
    expect(puts(calls)).toHaveLength(1);
    expect(screen.getAllByRole('alert').length).toBeGreaterThan(0);
  });

  it('empty check: a published package alone means enabling needs no empty-page dialog', async () => {
    const { calls } = setup({
      initial: { ...view, services: [], packages: [{ ...pkg, published: true }] } as PortalView,
    });
    await row();
    fireEvent.click(screen.getByRole('switch', { name: 'App khách hàng' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(screen.queryByRole('dialog', { name: 'Trang của khách sẽ trống' })).toBeNull();
  });

  it('empty check: with nothing published enabling asks for confirmation', async () => {
    setup({ initial: { ...view, services: [], packages: [pkg] } as PortalView });
    await row();
    fireEvent.click(screen.getByRole('switch', { name: 'App khách hàng' }));
    expect(await screen.findByRole('dialog', { name: 'Trang của khách sẽ trống' })).toBeTruthy();
  });
});
