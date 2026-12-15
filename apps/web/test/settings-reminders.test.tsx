// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { DEFAULT_BOOKING_TEMPLATES, validateBookingTemplate } from '@spamkt/shared';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { ShiftsSettingsPage } from '../components/settings/shifts/shifts-settings-page';
import {
  json,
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
const tpl = (key: 'reminder_24h' | 'reminder_2h') => ({
  text: DEFAULT_BOOKING_TEMPLATES[key],
  isDefault: true,
});
const booking = (r24 = true) => ({
  publicEnabled: false,
  consentTextVersion: null,
  overlapPolicy: 'block',
  startMode: 'step',
  reminders: { reminder_24h: r24, reminder_2h: true },
  messageTemplates: { reminder_24h: tpl('reminder_24h'), reminder_2h: tpl('reminder_2h') },
});
function setup(patch?: (call: Call) => Response) {
  return mockApi((call) => {
    if (call.path === '/me') return json(owner);
    if (call.path === '/tenant/booking')
      return call.method === 'PATCH' ? (patch?.(call) ?? json(booking(false))) : json(booking());
    if (/\/booking-settings$/.test(call.path))
      return json({
        branchId: uid(2),
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        useShifts: false,
        openingHours: [],
        closures: [],
      });
    if (/shift-templates/.test(call.path)) return json({ items: [], suggestedAvailable: false });
    return undefined;
  });
}
const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');

describe('reminder settings', () => {
  it('loads both switches and patches only the flipped one', async () => {
    const calls = setup();
    renderScreen(<ShiftsSettingsPage />);
    const s24 = await screen.findByRole('switch', { name: 'Nhắc trước 24 giờ' });
    expect(s24.getAttribute('aria-checked')).toBe('true');
    expect(
      screen.getByRole('switch', { name: 'Nhắc trước 2 giờ' }).getAttribute('aria-checked'),
    ).toBe('true');
    fireEvent.click(s24);
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]!.body).toEqual({ reminders: { reminder_24h: false } });
  });

  it('keeps the old state when the patch fails', async () => {
    setup(() => problem(500, 'INTERNAL'));
    renderScreen(<ShiftsSettingsPage />);
    const s24 = await screen.findByRole('switch', { name: 'Nhắc trước 24 giờ' });
    fireEvent.click(s24);
    await screen.findByRole('alert');
    expect(s24.getAttribute('aria-checked')).toBe('true');
  });

  it('edits the 2h template with preview, saves and restores', async () => {
    const calls = setup();
    renderScreen(<ShiftsSettingsPage />);
    fireEvent.click(await screen.findByRole('radio', { name: 'Nhắc trước 2 giờ' }));
    const area = screen.getByRole<HTMLTextAreaElement>('textbox', { name: 'Nhắc trước 2 giờ' });
    fireEvent.change(area, { target: { value: 'Chào {ten_khach}, hẹn lúc {gio_hen}' } });
    expect(screen.getByText('Chào chị Ngọc Anh, hẹn lúc 15:00 14/11/2026')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]!.body).toEqual({
      messageTemplates: { reminder_2h: 'Chào {ten_khach}, hẹn lúc {gio_hen}' },
    });
  });

  it('rejects {link} in a reminder template', () => {
    const result = validateBookingTemplate('reminder_2h', 'Xem {link}');
    expect(result.ok).toBe(false);
  });
});
