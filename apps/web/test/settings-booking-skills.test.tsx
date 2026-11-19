// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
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
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const scope = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': { ...scope, all: true } },
};
const manager = { ...managerMe, permissions: { 'booking.settings': scope } };
type Staff = components['schemas']['StaffSkillsEntryDto'];
type Service = components['schemas']['BranchServiceItemDto'];
const staff: Staff[] = [
  {
    userId: uid(50),
    displayName: 'Nhân viên Một',
    isDoctor: true,
    status: 'active',
    serviceIds: [uid(40), uid(41)],
  },
  {
    userId: uid(51),
    displayName: 'Nhân viên Hai',
    isDoctor: false,
    status: 'active',
    serviceIds: [uid(40)],
  },
  { userId: uid(52), displayName: 'Nhân viên Ba', isDoctor: false, status: null, serviceIds: [] },
];
const services: Service[] = [false, true].map((requiresDoctor, i) => ({
  service: {
    id: uid(40 + i),
    name: `Dịch vụ ${i + 1}`,
    requiresDoctor,
    status: 'active',
    durationMinutes: 60,
    cleanupMinutes: 5,
    category: null,
    description: null,
    priceVnd: null,
    resourceKind: null,
    sortOrder: i,
    version: 1,
    updatedAt: '2026-11-19T00:00:00Z',
  },
  enabled: true,
  durationMinutes: null,
  cleanupMinutes: null,
  effectiveDurationMinutes: 60,
  effectiveCleanupMinutes: 5,
}));
const path = (branch = uid(2)) => `/branches/${branch}/staff-skills`;
function setup({
  me = owner as typeof owner | typeof manager,
  items = staff,
  serviceItems = services,
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  items?: Staff[];
  serviceItems?: Service[];
  onRequest?: (call: Call) => Response | undefined;
} = {}) {
  let current = structuredClone(items);
  const calls = mockApi((call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/tenant')
      return json({
        id: uid(70),
        name: 'Spa Hoa Mai',
        slug: 'hoamai',
        logoUrl: null,
        defaultHostname: 'hoamai.spa.localhost',
        settings: { loginOtp: 'off', brandColor: 'teal' },
      });
    const response = onRequest?.(call);
    if (response) return response;
    if (call.path === path(uid(3)))
      return json({ items: [{ ...staff[2]!, displayName: 'Nhân viên cơ sở Ba' }] });
    if (call.path === path()) return json({ items: current });
    if (call.method === 'PUT' && call.path.startsWith(`${path()}/`)) {
      const userId = call.path.split('/').at(-1)!;
      current = current.map((s) => (s.userId === userId ? ({ ...s, ...call.body } as Staff) : s));
      return json(current.find((s) => s.userId === userId));
    }
    if (/\/branches\/[^/]+\/services$/.test(call.path)) return json({ items: serviceItems });
    if (call.path.endsWith('/booking-settings'))
      return json({
        branchId: call.path.split('/')[2],
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        openingHours: [],
        closures: [],
      });
    if (call.path === '/services' || call.path.endsWith('/resources')) return json({ items: [] });
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  return calls;
}
async function row(name = staff[0]!.displayName) {
  return within((await screen.findByRole('heading', { name, level: 3 })).closest('li')!);
}
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
async function save(r: Awaited<ReturnType<typeof row>>, calls: Call[]) {
  fireEvent.click(r.getByRole('button', { name: 'Lưu' }));
  await waitFor(() => expect(puts(calls)).toHaveLength(1));
}

describe('booking staff skills', () => {
  it('loads the owner selected branch and displays three staff cards', async () => {
    const calls = setup();
    await row();
    const panel = screen
      .getByRole('heading', { name: 'Kỹ năng' })
      .closest<HTMLElement>('[data-slot="card"]')!;
    expect(within(panel).getAllByRole('listitem')).toHaveLength(3);
    for (const suffix of ['staff-skills', 'services'])
      expect(calls).toContainEqual(
        expect.objectContaining({ method: 'GET', path: `/branches/${uid(2)}/${suffix}` }),
      );
    expect(calls.some((c) => c.path.includes(uid(3)))).toBe(false);
  });
  it('locks doctor-only services for non-doctors and unlocks them before saving in service order', async () => {
    const calls = setup();
    const r = await row(staff[1]!.displayName);
    const doctorOnly = r.getByRole<HTMLInputElement>('checkbox', { name: 'Dịch vụ 2' });
    expect(doctorOnly.disabled).toBe(true);
    expect(r.getByText('Chỉ bác sỹ')).toBeTruthy();
    fireEvent.click(r.getByRole('checkbox', { name: 'Bác sỹ' }));
    expect(doctorOnly.disabled).toBe(false);
    // Select in reverse order to prove that the request follows the service list.
    fireEvent.click(r.getByRole('checkbox', { name: 'Dịch vụ 1' }));
    fireEvent.click(doctorOnly);
    fireEvent.click(r.getByRole('checkbox', { name: 'Dịch vụ 1' }));
    await save(r, calls);
    expect(puts(calls)[0]).toMatchObject({
      path: `${path()}/${uid(51)}`,
      body: {
        isDoctor: true,
        status: 'active',
        serviceIds: [uid(40), uid(41)],
      },
    });
    await screen.findByText('Đã lưu');
    expect(calls.filter((c) => c.path === path())).toHaveLength(2);
  });
  it('removes and locks doctor-only skills when doctor status is cleared', async () => {
    const calls = setup();
    const r = await row();
    fireEvent.click(r.getByRole('checkbox', { name: 'Bác sỹ' }));
    const control = r.getByRole<HTMLInputElement>('checkbox', { name: 'Dịch vụ 2' });
    expect(control.checked).toBe(false);
    expect(control.disabled).toBe(true);
    await save(r, calls);
    expect(puts(calls)[0]?.body).toEqual({
      isDoctor: false,
      status: 'active',
      serviceIds: [uid(40)],
    });
  });
  it.each([false, true])(
    'normalizes null status and accepts the switch being off: %s',
    async (off) => {
      const calls = setup();
      const r = await row(staff[2]!.displayName);
      expect(r.getByRole('switch', { name: 'Nhận lịch' }).getAttribute('aria-checked')).toBe(
        'true',
      );
      if (off) fireEvent.click(r.getByRole('switch', { name: 'Nhận lịch' }));
      await save(r, calls);
      expect(puts(calls)[0]?.body).toEqual({
        isDoctor: false,
        status: off ? 'inactive' : 'active',
        serviceIds: [],
      });
    },
  );
  it.each([
    [422, 'PERFORMER_NOT_QUALIFIED', 'Chỉ bác sỹ mới làm được dịch vụ này.', false],
    [422, 'PERFORMER_NOT_ELIGIBLE', 'Nhân viên hoặc dịch vụ không hợp lệ.', true],
    [422, 'SERVICE_NOT_FOUND', 'Nhân viên hoặc dịch vụ không hợp lệ.', true],
    [404, 'NOT_FOUND', 'Mục này không còn tồn tại.', false],
  ] as const)(
    'reports %s %s and offers reload when eligibility changes',
    async (status, code, message, reload) => {
      const calls = setup({
        onRequest: (c) => (c.method === 'PUT' ? problem(status, code) : undefined),
      });
      const r = await row();
      await save(r, calls);
      expect(await r.findByText(message)).toBeTruthy();
      if (reload) {
        fireEvent.click(r.getByRole('button', { name: 'Tải lại' }));
        await waitFor(() => expect(calls.filter((c) => c.path === path())).toHaveLength(2));
        expect(calls.filter((c) => c.path === `/branches/${uid(2)}/services`)).toHaveLength(2);
        await waitFor(() => expect(screen.queryByText(message)).toBeNull());
      }
    },
  );
  it('discards old cards and loads both lists after changing branches', async () => {
    const calls = setup();
    const r = await row();
    fireEvent.click(r.getByRole('checkbox', { name: 'Bác sỹ' }));
    fireEvent.change(screen.getByLabelText('Cơ sở đang cấu hình'), { target: { value: uid(3) } });
    await row('Nhân viên cơ sở Ba');
    expect(screen.queryByRole('heading', { name: staff[0]!.displayName })).toBeNull();
    for (const suffix of ['staff-skills', 'services'])
      expect(calls).toContainEqual(
        expect.objectContaining({ method: 'GET', path: `/branches/${uid(3)}/${suffix}` }),
      );
  });
  it('shows the branch manager cards and only requests the permitted branch', async () => {
    const calls = setup({ me: manager });
    await row();
    expect(
      within(screen.getByLabelText('Cơ sở đang cấu hình')).getAllByRole('option'),
    ).toHaveLength(1);
    expect(
      calls
        .filter((c) => c.path.startsWith('/branches/'))
        .every((c) => c.path.startsWith(`/branches/${uid(2)}/`)),
    ).toBe(true);
  });
  it.each([false, true])(
    'shows an empty state with no staff; no services: %s',
    async (noServices) => {
      setup({ items: [], serviceItems: noServices ? [] : services });
      expect(await screen.findByText('Chưa có nhân viên nào ở cơ sở này.')).toBeTruthy();
    },
  );
  it('keeps staff editable when the service list is empty', async () => {
    const calls = setup({ serviceItems: [] });
    const r = await row();
    expect(r.getByText('Chưa có dịch vụ nào.')).toBeTruthy();
    await save(r, calls);
    expect(puts(calls)[0]?.body.serviceIds).toEqual([]);
  });
  it('hides archived services', async () => {
    setup({
      serviceItems: [
        services[0]!,
        { ...services[1]!, service: { ...services[1]!.service, status: 'archived' } },
      ],
    });
    const r = await row();
    expect(r.queryByRole('checkbox', { name: 'Dịch vụ 2' })).toBeNull();
  });
  it.each(['staff-skills', 'services'])('retries a failed %s load', async (suffix) => {
    let failed = false;
    const calls = setup({
      onRequest: (c) => {
        if (c.path !== `/branches/${uid(2)}/${suffix}` || failed) return undefined;
        failed = true;
        return problem(403, 'FORBIDDEN');
      },
    });
    const panel = (await screen.findByRole('heading', { name: 'Kỹ năng' })).closest<HTMLElement>(
      '[data-slot="card"]',
    )!;
    fireEvent.click(await within(panel).findByRole('button', { name: 'Thử lại' }));
    await row();
    expect(
      calls.filter((c) => c.path === `/branches/${uid(2)}/${suffix}`).length,
    ).toBeGreaterThanOrEqual(2);
  });
});

describe('nextSkillDraft', () => {
  it.each([false, true])(
    'drops doctor-only services only when doctor is %s and deduplicates IDs',
    async (isDoctor) => {
      const { nextSkillDraft } = await import('../lib/booking/skills');
      const draft = {
        isDoctor: true,
        status: 'active' as const,
        serviceIds: [uid(40), uid(41), uid(40)],
      };
      const result = nextSkillDraft(
        draft,
        { isDoctor },
        services.map((s) => s.service),
      );
      expect(result).toEqual({
        ...draft,
        isDoctor,
        serviceIds: isDoctor ? [uid(40), uid(41)] : [uid(40)],
      });
      expect(draft.serviceIds).toEqual([uid(40), uid(41), uid(40)]);
    },
  );
});
