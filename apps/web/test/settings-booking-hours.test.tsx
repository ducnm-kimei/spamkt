// @vitest-environment jsdom
import { BOOKING_CLOSURES_MAX } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
import { hoursKey } from '../lib/booking/hours';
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
  window.history.replaceState(null, '', '#booking-setup-hours');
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
const title = 'Giờ mở cửa';
const path = (branchId = uid(2)) => `/branches/${branchId}/booking-settings`;
type Hours = components['schemas']['BranchBookingSettingsDto'];
const defaults: Hours = {
  branchId: uid(2),
  version: 0,
  minLeadMinutes: 60,
  maxAdvanceDays: 14,
  slotStepMinutes: 15,
  useShifts: false,
  openingHours: [],
  closures: [],
};
function setup({
  me = owner as typeof owner | typeof manager,
  data = defaults,
  onRequest,
  client,
}: {
  me?: typeof owner | typeof manager;
  data?: Hours;
  onRequest?: (call: Call) => Response | undefined;
  client?: QueryClient;
} = {}) {
  let current = structuredClone(data);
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
    if (call.method === 'GET' && call.path === '/tenant/booking')
      return json({
        publicEnabled: false,
        consentTextVersion: null,
        overlapPolicy: 'block',
        startMode: 'step',
        reminders: { reminder_24h: true, reminder_2h: true },
        messageTemplates: {
          received: { text: 'Tin mặc định', isDefault: true },
          confirmed: { text: 'Tin mặc định', isDefault: true },
          proposed: { text: 'Tin mặc định', isDefault: true },
          rejected: { text: 'Tin mặc định', isDefault: true },
          reminder_24h: { text: 'Tin mặc định', isDefault: true },
          reminder_2h: { text: 'Tin mặc định', isDefault: true },
        },
      } satisfies components['schemas']['BookingSettingsDto']);
    if (call.path.endsWith('/booking-settings/checklist'))
      return json({ branchId: call.path.split('/')[2], items: [] });
    const response = onRequest?.(call);
    if (response) return response;
    if (call.method === 'GET' && /^\/branches\/[^/]+\/staff-skills$/.test(call.path))
      return json({ items: [] });
    if (call.path === path(uid(3)))
      return json({ ...defaults, branchId: uid(3), minLeadMinutes: 90 });
    if (call.path === path()) {
      if (call.method === 'PUT')
        current = { ...call.body, branchId: uid(2), version: current.version + 1 } as Hours;
      return json(current);
    }
    if (call.path === '/services' || /\/(services|resources)$/.test(call.path))
      return json({ items: [] });
    return undefined;
  });
  renderScreen(<BookingSettingsPage />, client);
  return calls;
}
async function panel() {
  await screen.findByRole('checkbox', { name: 'Mở Thứ Hai' });
  return within(screen.getByRole('region', { name: title }));
}
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
const puts = (calls: Call[]) => calls.filter((call) => call.method === 'PUT');
async function monday(two = false) {
  const p = await panel();
  fireEvent.click(p.getByRole('checkbox', { name: 'Mở Thứ Hai' }));
  if (two) fireEvent.click(p.getByRole('button', { name: 'Thêm khoảng 2 Thứ Hai' }));
  return p;
}
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
const range = (n: number, opens: string, closes: string) => {
  change(`Thứ Hai ${n} Từ`, opens);
  change(`Thứ Hai ${n} Đến`, closes);
};

describe('booking opening hours', () => {
  it('keeps the draft and its version when settings refresh in the background', async () => {
    let refreshed = false;
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const calls = setup({
      client,
      onRequest: (call) =>
        refreshed && call.method === 'GET' && call.path === path()
          ? json({ ...defaults, version: 4, minLeadMinutes: 90 })
          : undefined,
    });
    await monday();
    change('Đặt trước tối thiểu (phút)', '120');
    refreshed = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: hoursKey(uid(2)) });
    });
    expect(screen.getByLabelText<HTMLInputElement>('Đặt trước tối thiểu (phút)').value).toBe('120');
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Mở Thứ Hai' }).checked).toBe(
      true,
    );
    save();
    await screen.findByText('Đã lưu');
    expect(puts(calls)[0]?.body).toEqual(
      expect.objectContaining({ version: 0, minLeadMinutes: 120 }),
    );
  });

  it('limits days to two ranges and omits a closed day from the request', async () => {
    const calls = setup();
    const p = await monday(true);
    expect(p.queryByRole('button', { name: 'Thêm khoảng 2 Thứ Hai' })).toBeNull();
    fireEvent.click(p.getByRole('button', { name: 'Bỏ khoảng 2 Thứ Hai' }));
    expect(p.queryByLabelText('Thứ Hai 2 Từ')).toBeNull();
    fireEvent.click(p.getByRole('checkbox', { name: 'Mở Thứ Hai' }));
    save();
    await screen.findByText('Đã lưu');
    expect(puts(calls)[0]?.body.openingHours).toEqual([]);
  });

  it('shows the unset notice and opens a new day with the default range', async () => {
    setup();
    const p = await monday();
    expect(p.getByText('Chưa đặt giờ mở cửa: cơ sở không nhận lịch.')).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Thứ Hai 1 Từ').value).toBe('08:00');
    expect(screen.getByLabelText<HTMLInputElement>('Thứ Hai 1 Đến').value).toBe('20:00');
    expect(p.getAllByRole('checkbox')).toHaveLength(7);
  });

  it('saves two ranges and a closure, then uses the returned version', async () => {
    const calls = setup();
    const p = await monday(true);
    range(1, '09:00', '12:00');
    range(2, '13:00', '20:00');
    change('Đặt trước tối thiểu (phút)', '120');
    change('Đặt trước tối đa (ngày)', '30');
    change('Bước khung giờ (phút)', '30');
    fireEvent.click(p.getByRole('button', { name: 'Thêm ngày' }));
    change('Ngày đóng cửa 1', '2027-04-30');
    change('Lý do 1', 'Lễ');
    save();
    await screen.findByText('Đã lưu');
    expect(puts(calls)[0]?.body).toEqual({
      version: 0,
      minLeadMinutes: 120,
      maxAdvanceDays: 30,
      slotStepMinutes: 30,
      openingHours: [
        { weekday: 1, opensAt: '09:00', closesAt: '12:00' },
        { weekday: 1, opensAt: '13:00', closesAt: '20:00' },
      ],
      closures: [{ date: '2027-04-30', reason: 'Lễ' }],
    });
    save();
    await waitFor(() => expect(puts(calls)[1]?.body.version).toBe(1));
  });

  it.each([
    ['12:00', '14:00', '13:00', '20:00', false],
    ['09:00', '12:00', '12:00', '20:00', true],
    ['20:00', '08:00', '13:00', '19:00', false],
  ])('validates ranges %s–%s and %s–%s', async (a, b, c, d, valid) => {
    const calls = setup();
    await monday(true);
    range(1, a, b);
    range(2, c, d);
    save();
    if (valid) await screen.findByText('Đã lưu');
    else {
      expect((await screen.findByRole('alert')).textContent).toMatch(/chồng nhau|trước giờ đóng/);
      const input = screen.getByLabelText('Thứ Hai 1 Từ');
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(document.getElementById(input.getAttribute('aria-describedby')!)).toBeTruthy();
    }
    expect(puts(calls)).toHaveLength(valid ? 1 : 0);
  });

  it.each([
    [1440, 1, false],
    [1439, 1, true],
    [20160, 14, false],
    [20159, 14, false],
  ])(
    'validates lead %d with advance %d against the shared schema',
    async (lead, advance, valid) => {
      const calls = setup();
      await panel();
      change('Đặt trước tối thiểu (phút)', String(lead));
      change('Đặt trước tối đa (ngày)', String(advance));
      save();
      if (valid) await screen.findByText('Đã lưu');
      else await screen.findByRole('alert');
      expect(puts(calls)).toHaveLength(valid ? 1 : 0);
    },
  );

  it('marks duplicate closure dates below both inputs and blocks saving', async () => {
    const calls = setup();
    const p = await panel();
    for (let i = 1; i <= 2; i++) {
      fireEvent.click(p.getByRole('button', { name: 'Thêm ngày' }));
      change(`Ngày đóng cửa ${i}`, '2027-04-30');
    }
    save();
    expect(p.getAllByText('Ngày đóng cửa bị trùng.').length).toBeGreaterThanOrEqual(2);
    const date = screen.getByLabelText('Ngày đóng cửa 2');
    expect(date.getAttribute('aria-invalid')).toBe('true');
    expect(document.getElementById(date.getAttribute('aria-describedby')!)?.textContent).toContain(
      'Ngày đóng cửa bị trùng.',
    );
    expect(puts(calls)).toHaveLength(0);
    fireEvent.click(p.getByRole('button', { name: 'Xóa ngày 2' }));
    save();
    await screen.findByText('Đã lưu');
    expect(puts(calls)[0]?.body.closures).toEqual([{ date: '2027-04-30', reason: null }]);
  });

  it('caps closure rows and the reason length', async () => {
    setup({
      data: {
        ...defaults,
        closures: Array.from({ length: BOOKING_CLOSURES_MAX }, (_, i) => ({
          date: new Date(Date.UTC(2027, 0, i + 1)).toISOString().slice(0, 10),
          reason: null,
        })),
      },
    });
    const p = await panel();
    expect(p.getByRole<HTMLButtonElement>('button', { name: 'Thêm ngày' }).disabled).toBe(true);
    expect(p.getByLabelText<HTMLInputElement>('Lý do 1').maxLength).toBe(200);
  });

  it('reloads after a conflict and discards the draft', async () => {
    const calls = setup({
      onRequest: (call) => (call.method === 'PUT' ? problem(409, 'VERSION_CONFLICT') : undefined),
    });
    await monday();
    change('Đặt trước tối thiểu (phút)', '120');
    save();
    await screen.findByText('Cài đặt vừa được người khác sửa. Hãy tải lại.');
    fireEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Đặt trước tối thiểu (phút)').value).toBe(
        '60',
      ),
    );
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Mở Thứ Hai' }).checked).toBe(
      false,
    );
    expect(calls.filter((call) => call.method === 'GET' && call.path === path())).toHaveLength(2);
  });

  it('reports server opening-hour overlap', async () => {
    setup({
      onRequest: (call) =>
        call.method === 'PUT' ? problem(409, 'OPENING_HOURS_OVERLAP') : undefined,
    });
    await panel();
    save();
    expect(
      await screen.findByText('Hai khoảng giờ trong cùng một ngày không được chồng nhau.'),
    ).toBeTruthy();
  });

  it('discards drafts and loads settings when changing branches', async () => {
    const calls = setup();
    await monday();
    change('Đặt trước tối thiểu (phút)', '120');
    change('Cơ sở đang cấu hình', uid(3));
    await waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Đặt trước tối thiểu (phút)').value).toBe(
        '90',
      ),
    );
    expect(screen.getByRole<HTMLInputElement>('checkbox', { name: 'Mở Thứ Hai' }).checked).toBe(
      false,
    );
    expect(calls).toContainEqual(expect.objectContaining({ method: 'GET', path: path(uid(3)) }));
  });

  it('lets a branch manager see and save only the covered branch', async () => {
    const calls = setup({ me: manager });
    await panel();
    save();
    await screen.findByText('Đã lưu');
    expect(screen.getByRole('heading', { name: title })).toBeTruthy();
    expect(
      within(screen.getByLabelText('Cơ sở đang cấu hình'))
        .getAllByRole('option')
        .map((o) => o.getAttribute('value')),
    ).toEqual([uid(2)]);
    expect(
      calls
        .filter((c) => c.path.startsWith('/branches/'))
        .every((c) => c.path.startsWith(`/branches/${uid(2)}/`)),
    ).toBe(true);
    expect(puts(calls)[0]?.path).toBe(path());
  });

  it('retries failed hours loading', async () => {
    let failed = false;
    const calls = setup({
      onRequest: (call) => {
        if (call.path !== path() || failed) return undefined;
        failed = true;
        return problem(403, 'FORBIDDEN');
      },
    });
    await screen.findByText('Bạn không có quyền sửa mục này.');
    fireEvent.click(screen.getByRole('button', { name: 'Thử lại tải giờ mở cửa' }));
    await panel();
    expect(calls.filter((c) => c.path === path())).toHaveLength(2);
  });
});
