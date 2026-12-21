// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
import {
  EMPTY_SKILLS_FILTER,
  isSkillsFilterActive,
  matchesStaff,
  splitMatches,
  type SkillsFilter,
} from '../lib/booking/skills';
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
  window.history.replaceState(null, '', '#booking-setup-skills');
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
    imageUrl: null,
    hasImage: false,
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
    const panel = screen.getByRole('region', { name: 'Ai làm được dịch vụ nào' });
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
    const panel = await screen.findByRole('region', { name: 'Ai làm được dịch vụ nào' });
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

describe('staff skills filtering helpers', () => {
  const activeServices = services.map((s) => s.service);
  const filterWith = (patch: Partial<SkillsFilter>): SkillsFilter => ({
    ...EMPTY_SKILLS_FILTER,
    ...patch,
  });
  const names = (items: Staff[], filter: SkillsFilter) =>
    items.filter((p) => matchesStaff(p, activeServices, filter)).map((p) => p.displayName);
  const inactive: Staff = {
    ...staff[1]!,
    userId: uid(53),
    displayName: 'Nhân viên Bốn',
    status: 'inactive',
  };

  it('matches display names case-insensitively and treats empty or whitespace as all', () => {
    expect(names(staff, filterWith({ query: 'nhân viên một' }))).toEqual(['Nhân viên Một']);
    expect(names(staff, filterWith({ query: 'NHÂN VIÊN HAI' }))).toEqual(['Nhân viên Hai']);
    expect(names(staff, filterWith({ query: '' }))).toEqual(staff.map((p) => p.displayName));
    expect(names(staff, filterWith({ query: '   ' }))).toEqual(staff.map((p) => p.displayName));
  });

  it('matches assigned service names and never unassigned services', () => {
    expect(names(staff, filterWith({ query: 'Dịch vụ 2' }))).toEqual(['Nhân viên Một']);
    expect(names(staff, filterWith({ query: 'dịch vụ 1' }))).toEqual([
      'Nhân viên Một',
      'Nhân viên Hai',
    ]);
  });

  it('filters by missing or active status, treating null as active', () => {
    const items = [...staff, inactive];
    expect(names(items, filterWith({ status: 'missing' }))).toEqual(['Nhân viên Ba']);
    expect(names(items, filterWith({ status: 'active' }))).toEqual([
      'Nhân viên Một',
      'Nhân viên Hai',
      'Nhân viên Ba',
    ]);
  });

  it('filters by doctor flag and combines filters with AND', () => {
    expect(names(staff, filterWith({ doctor: 'doctor' }))).toEqual(['Nhân viên Một']);
    expect(names(staff, filterWith({ doctor: 'nonDoctor' }))).toEqual([
      'Nhân viên Hai',
      'Nhân viên Ba',
    ]);
    expect(
      names(
        [...staff, inactive],
        filterWith({ query: 'Dịch vụ 1', status: 'active', doctor: 'nonDoctor' }),
      ),
    ).toEqual(['Nhân viên Hai']);
  });

  it('reports whether any filter is active', () => {
    expect(isSkillsFilterActive(EMPTY_SKILLS_FILTER)).toBe(false);
    expect(isSkillsFilterActive(filterWith({ query: '   ' }))).toBe(false);
    expect(isSkillsFilterActive(filterWith({ query: 'Hai' }))).toBe(true);
    expect(isSkillsFilterActive(filterWith({ status: 'missing' }))).toBe(true);
    expect(isSkillsFilterActive(filterWith({ doctor: 'doctor' }))).toBe(true);
  });
});

describe('splitMatches', () => {
  it('splits non-overlapping matches from the original text and joins back to the input', () => {
    const pieces = splitMatches('Dịch vụ 1', 'vụ');
    expect(pieces).toEqual([
      { text: 'Dịch ', match: false },
      { text: 'vụ', match: true },
      { text: ' 1', match: false },
    ]);
    expect(pieces.map((piece) => piece.text).join('')).toBe('Dịch vụ 1');
    expect(pieces.filter((piece) => piece.match)).toHaveLength(1);
    expect(splitMatches('Dịch vụ 1', 'VỤ')).toEqual(pieces);
  });

  it('returns one non-match piece for an empty query or an unmatched unaccented query', () => {
    expect(splitMatches('Dịch vụ 1', '')).toEqual([{ text: 'Dịch vụ 1', match: false }]);
    expect(splitMatches('Dịch vụ 1', '   ')).toEqual([{ text: 'Dịch vụ 1', match: false }]);
    expect(splitMatches('Dịch vụ 1', 'dich vu')).toEqual([{ text: 'Dịch vụ 1', match: false }]);
  });
});

describe('staff skills grid and filters', () => {
  const panel = () => screen.findByRole('region', { name: 'Ai làm được dịch vụ nào' });
  const searchbox = (region: HTMLElement) =>
    within(region).getByRole<HTMLInputElement>('searchbox', {
      name: 'Tìm nhân viên hoặc dịch vụ',
    });

  it('filters staff by search text and announces the visible count', async () => {
    setup();
    const region = await panel();
    fireEvent.change(searchbox(region), { target: { value: 'Hai' } });
    expect(within(region).getAllByRole('listitem')).toHaveLength(1);
    expect(within(region).getAllByRole('heading', { level: 3 })).toHaveLength(1);
    expect(within(region).getByRole('heading', { name: 'Nhân viên Hai', level: 3 })).toBeTruthy();
    expect(within(region).getByRole('status').textContent).toBe('1 nhân viên');
  });

  it('filters by service name while keeping heading and checkbox names intact', async () => {
    setup();
    const region = await panel();
    fireEvent.change(searchbox(region), { target: { value: 'Dịch vụ 2' } });
    expect(within(region).getAllByRole('listitem')).toHaveLength(1);
    const card = within(region)
      .getByRole('heading', { name: 'Nhân viên Một', level: 3 })
      .closest('li')!;
    expect(within(card).getByText('Dịch vụ 2', { selector: 'mark' })).toBeTruthy();
    expect(within(card).getByRole('heading', { name: 'Nhân viên Một', level: 3 })).toBeTruthy();
    expect(within(card).getByRole('checkbox', { name: 'Dịch vụ 2' })).toBeTruthy();
  });

  it('filters by missing and active status', async () => {
    setup();
    const region = await panel();
    const status = within(region).getByLabelText('Trạng thái');
    fireEvent.change(status, { target: { value: 'missing' } });
    expect(within(region).getAllByRole('listitem')).toHaveLength(1);
    expect(within(region).getByRole('heading', { name: 'Nhân viên Ba', level: 3 })).toBeTruthy();
    fireEvent.change(status, { target: { value: 'active' } });
    expect(within(region).getAllByRole('listitem')).toHaveLength(3);
  });

  it('filters by doctor flag', async () => {
    setup();
    const region = await panel();
    fireEvent.change(within(region).getByLabelText('Lọc theo bác sỹ'), {
      target: { value: 'doctor' },
    });
    expect(within(region).getAllByRole('listitem')).toHaveLength(1);
    expect(within(region).getByRole('heading', { name: 'Nhân viên Một', level: 3 })).toBeTruthy();
  });

  it('shows a no-match empty state and clears filters with focus on the search box', async () => {
    setup();
    const region = await panel();
    expect(within(region).queryByRole('button', { name: 'Xóa bộ lọc' })).toBeNull();
    const search = searchbox(region);
    fireEvent.change(search, { target: { value: 'zzz' } });
    expect(within(region).queryAllByRole('listitem')).toHaveLength(0);
    expect(
      within(region).getByRole('heading', { name: 'Không có nhân viên phù hợp', level: 3 }),
    ).toBeTruthy();
    expect(within(region).getByRole('status').textContent).toBe('0 nhân viên');
    fireEvent.click(within(region).getByRole('button', { name: 'Xóa bộ lọc' }));
    expect(within(region).getAllByRole('listitem')).toHaveLength(3);
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
    expect(within(region).queryByRole('button', { name: 'Xóa bộ lọc' })).toBeNull();
  });

  it('keeps a hidden draft while filtered and saves it after clearing', async () => {
    const calls = setup();
    const hai = await row(staff[1]!.displayName);
    fireEvent.click(hai.getByRole('checkbox', { name: 'Bác sỹ' }));
    expect(hai.getByRole<HTMLInputElement>('checkbox', { name: 'Bác sỹ' }).checked).toBe(true);
    const region = await panel();
    fireEvent.change(searchbox(region), { target: { value: 'Một' } });
    expect(within(region).getAllByRole('listitem')).toHaveLength(1);
    fireEvent.click(within(region).getByRole('button', { name: 'Xóa bộ lọc' }));
    const haiAgain = await row(staff[1]!.displayName);
    expect(haiAgain.getByRole<HTMLInputElement>('checkbox', { name: 'Bác sỹ' }).checked).toBe(true);
    await save(haiAgain, calls);
    expect(puts(calls)).toHaveLength(1);
    expect(puts(calls)[0]?.body).toMatchObject({ isDoctor: true });
  });

  it('shows skill counts and status badges outside the heading', async () => {
    setup();
    const one = await row(staff[0]!.displayName);
    expect(one.getByText('2/2 dịch vụ')).toBeTruthy();
    const oneHeading = one.getByRole('heading', { name: 'Nhân viên Một', level: 3 });
    const doctorBadge = one.getByText('Bác sỹ', { selector: 'span' });
    expect(oneHeading.contains(doctorBadge)).toBe(false);
    fireEvent.click(one.getByRole('checkbox', { name: 'Dịch vụ 1' }));
    expect(one.getByText('1/2 dịch vụ')).toBeTruthy();
    const three = await row(staff[2]!.displayName);
    const threeHeading = three.getByRole('heading', { name: 'Nhân viên Ba', level: 3 });
    const activeBadge = three.getByText('Đang hoạt động', { selector: 'span' });
    expect(threeHeading.contains(activeBadge)).toBe(false);
  });

  it('filters locally without refetching and saves one PUT for the filtered staff', async () => {
    const calls = setup();
    await row(staff[1]!.displayName);
    const gets = () => calls.filter((c) => c.method === 'GET' && c.path === path()).length;
    const before = gets();
    const region = await panel();
    fireEvent.change(searchbox(region), { target: { value: 'Hai' } });
    expect(gets()).toBe(before);
    await save(await row(staff[1]!.displayName), calls);
    expect(puts(calls)).toHaveLength(1);
    expect(puts(calls)[0]?.body).toEqual({
      isDoctor: false,
      status: 'active',
      serviceIds: [uid(40)],
    });
  });
});
