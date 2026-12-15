// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ShiftsSettingsPage } from '../components/settings/shifts/shifts-settings-page';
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

const all = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'shift.manage': all, 'booking.settings': all },
};
const manager = {
  ...managerMe,
  permissions: {
    'shift.manage': { all: false, branchIds: [uid(2)], assigned: false, own: false },
    'booking.settings': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
};
const hoursBody = (useShifts = false) => ({
  branchId: uid(2),
  version: 3,
  minLeadMinutes: 60,
  maxAdvanceDays: 14,
  slotStepMinutes: 15,
  useShifts,
  openingHours: [],
  closures: [],
});
const coverage = (people: number, days: number) => ({
  windowDays: 14,
  from: '2026-11-22',
  activePerformers: 3,
  performersWithoutShift: people,
  uncoveredDays: Array.from({ length: days }, (_, i) => ({ date: `2026-11-2${i}`, missing: 1 })),
});

function setup(
  opts: {
    me?: typeof owner | typeof manager;
    useShifts?: boolean;
    cov?: () => Response;
    put?: (call: Call) => Response;
  } = {},
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(opts.me ?? owner);
    if (call.path.endsWith('/shift-coverage')) return opts.cov?.() ?? json(coverage(0, 0));
    if (/\/booking-settings$/.test(call.path))
      return call.method === 'PUT'
        ? (opts.put?.(call) ?? json(hoursBody(true)))
        : json(hoursBody(opts.useShifts));
    if (call.path === '/tenant/booking')
      return json({
        publicEnabled: false,
        consentTextVersion: null,
        overlapPolicy: 'block',
        startMode: 'step',
        reminders: { reminder_24h: true, reminder_2h: true },
        messageTemplates: {},
      });
    if (/shift-templates/.test(call.path)) return json({ items: [], suggestedAvailable: false });
    return undefined;
  });
}
const sw = () => screen.findByRole('switch', { name: 'Đặt lịch theo ca làm của cơ sở' });
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');

describe('use_shifts switch', () => {
  it('enables directly when coverage has no gaps', async () => {
    const calls = setup();
    renderScreen(<ShiftsSettingsPage />);
    fireEvent.click(await sw());
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toMatchObject({ version: 3, useShifts: true });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('asks with numbers when gaps exist; cancel does not PUT, confirm does', async () => {
    const calls = setup({ cov: () => json(coverage(2, 3)) });
    renderScreen(<ShiftsSettingsPage />);
    fireEvent.click(await sw());
    await screen.findByText(/Còn 2 người chưa có ca, 3 ngày/);
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    expect(puts(calls)).toHaveLength(0);
    fireEvent.click(await sw());
    await screen.findByText(/Còn 2 người chưa có ca/);
    fireEvent.click(screen.getByRole('button', { name: 'Vẫn bật' }));
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toMatchObject({ useShifts: true });
  });

  it('turns off immediately without calling coverage', async () => {
    const calls = setup({ useShifts: true });
    renderScreen(<ShiftsSettingsPage />);
    fireEvent.click(await sw());
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]!.body).toMatchObject({ useShifts: false });
    expect(calls.some((c) => c.path.endsWith('/shift-coverage'))).toBe(false);
  });

  it('still asks when coverage fails to load', async () => {
    setup({ cov: () => problem(500, 'INTERNAL') });
    renderScreen(<ShiftsSettingsPage />);
    fireEvent.click(await sw());
    await screen.findByText(/Không kiểm tra được độ phủ/);
  });

  it('refetches hours on a version conflict', async () => {
    const calls = setup({ put: () => problem(409, 'VERSION_CONFLICT') });
    renderScreen(<ShiftsSettingsPage />);
    fireEvent.click(await sw());
    await screen.findByText(/đã tải lại/);
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && /\/booking-settings$/.test(c.path)),
      ).toHaveLength(2),
    );
  });

  it('shows the shift card but not reminders to a branch manager', async () => {
    setup({ me: manager });
    renderScreen(<ShiftsSettingsPage />);
    await sw();
    expect(screen.queryByText('Nhắc lịch')).toBeNull();
  });
});
