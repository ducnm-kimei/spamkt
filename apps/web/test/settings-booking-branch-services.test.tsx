// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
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

const scope = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...scope, all: true } },
};
const manager = { ...managerMe, permissions: { 'booking.settings': scope } };
const branchPath = (id: string) => `/branches/${id}/services`;
const branch2 = branchPath(uid(2));
const branch3 = branchPath(uid(3));
const putPath = `${branch2}/${uid(40)}`;
const title = 'Dịch vụ tại cơ sở';
const disabledNote = 'Dịch vụ không còn nhận lịch mới tại cơ sở này';
const durationLabel = 'Thời lượng (phút)';
const cleanupLabel = 'Dọn phòng (phút)';

type Item = components['schemas']['BranchServiceItemDto'];
function item(id: number, name: string, durationMinutes: number | null = null): Item {
  return {
    service: {
      id: uid(id),
      name,
      imageUrl: null,
      hasImage: false,
      durationMinutes: 60,
      cleanupMinutes: 5,
      category: null,
      description: null,
      priceVnd: null,
      requiresDoctor: false,
      resourceKind: null,
      sortOrder: 0,
      status: 'active',
      updatedAt: '2026-11-19T00:00:00Z',
      version: 1,
    },
    enabled: true,
    durationMinutes,
    cleanupMinutes: null,
    effectiveDurationMinutes: durationMinutes ?? 60,
    effectiveCleanupMinutes: 5,
  };
}

function setup({
  me = owner as typeof owner | typeof manager,
  items = [item(40, 'Chăm sóc da')],
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  items?: Item[];
  onRequest?: (call: Call) => Response | undefined;
} = {}) {
  let current = items;
  const calls = mockApi((call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/tenant') {
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    }
    const response = onRequest?.(call);
    if (response) return response;
    if (call.method === 'GET' && /^\/branches\/[^/]+\/staff-skills$/.test(call.path))
      return json({ items: [] });
    if (call.method === 'GET' && call.path.endsWith('/booking-settings'))
      return json({
        branchId: call.path.split('/')[2]!,
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        useShifts: false,
        openingHours: [],
        closures: [],
      } satisfies components['schemas']['BranchBookingSettingsDto']);
    if (call.path === '/services') return json({ items: [] });
    if (call.path === branch2) return json({ items: current });
    if (call.path === branch3)
      return json({ items: [item(40, 'Chăm sóc da'), item(42, 'Gội đầu')] });
    if (call.method === 'PUT' && call.path === putPath) {
      const { enabled, durationMinutes, cleanupMinutes } = call.body as Omit<
        components['schemas']['BranchServiceDto'],
        'serviceId'
      >;
      current = current.map((row) =>
        row.service.id === uid(40)
          ? {
              ...row,
              enabled,
              durationMinutes,
              cleanupMinutes,
              effectiveDurationMinutes: durationMinutes ?? row.service.durationMinutes,
              effectiveCleanupMinutes: cleanupMinutes ?? row.service.cleanupMinutes,
            }
          : row,
      );
      return json({ serviceId: uid(40), enabled, durationMinutes, cleanupMinutes });
    }
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  return calls;
}

async function row(name = 'Chăm sóc da') {
  const heading = await screen.findByRole('heading', { name });
  return within(heading.closest('li')!);
}

const puts = (calls: Call[]) =>
  calls
    .filter((call) => call.method === 'PUT')
    .map(({ method, path, search, body }) => ({ method, path, search, body }));
const selectBranch = () => screen.findByRole('combobox', { name: 'Cơ sở đang cấu hình' });

describe('branch booking services', () => {
  it('loads the selected branch and shows one row per service with spa defaults', async () => {
    const calls = setup({ items: [item(40, 'Chăm sóc da'), item(41, 'Massage')] });
    const heading = await screen.findByRole('heading', { name: title, level: 3 });
    const first = await row();
    await row('Massage');
    expect(within(heading.closest('[data-slot="card"]')!).getAllByRole('listitem')).toHaveLength(2);
    expect(first.getByRole('spinbutton', { name: durationLabel })).toBe(
      first.getByPlaceholderText('theo spa: 60'),
    );
    expect(calls).toContainEqual(expect.objectContaining({ method: 'GET', path: branch2 }));
  });

  it('replaces the rows and discards drafts when the owner changes branch', async () => {
    const calls = setup({ items: [item(40, 'Chăm sóc da', 15), item(41, 'Massage')] });
    const first = await row();
    await row('Massage');
    fireEvent.change(first.getByRole('spinbutton', { name: durationLabel }), {
      target: { value: '50' },
    });
    fireEvent.change(await selectBranch(), { target: { value: uid(3) } });
    await row('Gội đầu');
    expect(screen.queryByText('Massage')).toBeNull();
    expect(
      (await row()).getByRole<HTMLInputElement>('spinbutton', { name: durationLabel }).value,
    ).toBe('');
    expect(calls).toContainEqual(expect.objectContaining({ method: 'GET', path: branch3 }));
  });

  it.each([50, 5, 600])('saves %d minutes and inherits cleanup from the spa', async (duration) => {
    const calls = setup();
    const service = await row();
    fireEvent.change(service.getByRole('spinbutton', { name: durationLabel }), {
      target: { value: String(duration) },
    });
    fireEvent.click(service.getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(puts(calls)).toEqual([
      {
        method: 'PUT',
        path: putPath,
        search: '',
        body: { enabled: true, durationMinutes: duration, cleanupMinutes: null },
      },
    ]);
    expect(calls.filter((call) => call.method === 'GET' && call.path === branch2)).toHaveLength(2);
  });

  it('clears both overrides and keeps the service enabled', async () => {
    const calls = setup({ items: [item(40, 'Chăm sóc da', 15)] });
    const service = await row();
    const duration = service.getByRole<HTMLInputElement>('spinbutton', { name: durationLabel });
    expect(duration.value).toBe('15');
    fireEvent.click(service.getByRole('button', { name: 'Bỏ ghi đè' }));
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(duration.value).toBe('');
    expect(puts(calls)).toEqual([
      {
        method: 'PUT',
        path: putPath,
        search: '',
        body: { enabled: true, durationMinutes: null, cleanupMinutes: null },
      },
    ]);
  });

  it('saves a disabled service and shows that it no longer takes new bookings', async () => {
    const calls = setup();
    const service = await row();
    fireEvent.click(service.getByRole('switch', { name: 'Bật', checked: true }));
    fireEvent.click(service.getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(service.getByText(disabledNote, { exact: false })).toBeTruthy();
    expect(puts(calls)[0]?.body).toEqual({
      enabled: false,
      durationMinutes: null,
      cleanupMinutes: null,
    });
  });

  it.each([
    [durationLabel, '7'],
    [durationLabel, '605'],
    [cleanupLabel, '121'],
    [durationLabel, 'abc'],
  ])('blocks invalid %s value %s and associates its error with the field', async (label, value) => {
    const calls = setup();
    const service = await row();
    const input = service.getByRole<HTMLInputElement>('spinbutton', { name: label });
    if (value === 'abc') {
      // jsdom sanitizes a number input to empty but does not emulate browser editing validity.
      vi.spyOn(input, 'validity', 'get').mockReturnValue({ ...input.validity, badInput: true });
    }
    fireEvent.change(input, { target: { value } });
    fireEvent.click(service.getByRole('button', { name: 'Lưu' }));
    const error = await service.findByText('Dữ liệu chưa hợp lệ.');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect(input.getAttribute('aria-describedby')).toBe(error.id);
    expect(document.activeElement).toBe(input);
    expect(puts(calls)).toHaveLength(0);
  });

  it.each([
    [409, 'SERVICE_ARCHIVED', 'Dịch vụ đã lưu trữ.'],
    [404, 'BRANCH_NOT_FOUND', 'Mục này không còn tồn tại.'],
    [403, 'FORBIDDEN', 'Bạn không có quyền sửa mục này.'],
  ])('reports a write error (%d %s) inline', async (status, code, message) => {
    setup({ onRequest: (call) => (call.path === putPath ? problem(status, code) : undefined) });
    const service = await row();
    fireEvent.click(service.getByRole('button', { name: 'Lưu' }));
    expect((await service.findByText(message)).getAttribute('role')).toBe('alert');
  });

  it('lets a branch manager update services only for the covered branch', async () => {
    const calls = setup({ me: manager });
    const service = await row();
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(
      within(await selectBranch())
        .getAllByRole('option')
        .map((option) => option.getAttribute('value')),
    ).toEqual([uid(2)]);
    fireEvent.click(service.getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(
      calls.filter(({ path }) => !['/me', '/tenant'].includes(path)).map(({ path }) => path),
    ).toEqual([
      `/branches/${uid(2)}/booking-settings`,
      branch2,
      `/branches/${uid(2)}/resources`,
      `/branches/${uid(2)}/staff-skills`,
      `/branches/${uid(2)}/booking-settings/checklist`,
      putPath,
      branch2,
      `/branches/${uid(2)}/booking-settings/checklist`,
    ]);
  });

  it('shows the empty state for a branch without services', async () => {
    setup({ items: [] });
    expect(await screen.findByText('Chưa có dịch vụ nào để bật tại cơ sở này.')).toBeTruthy();
  });

  it('retries a failed list request for the same branch', async () => {
    let failed = false;
    const calls = setup({
      onRequest: ({ path }) => {
        if (path !== branch2 || failed) return undefined;
        failed = true;
        return problem(404, 'BRANCH_NOT_FOUND');
      },
    });
    const panel = within(
      (await screen.findByRole('heading', { name: title })).closest<HTMLElement>(
        '[data-slot="card"]',
      )!,
    );
    expect(await panel.findByText('Mục này không còn tồn tại.')).toBeTruthy();
    fireEvent.click(panel.getByRole('button', { name: 'Thử lại tải dịch vụ tại cơ sở' }));
    await row();
    await waitFor(() => expect(calls.filter(({ path }) => path === branch2)).toHaveLength(2));
  });
});
