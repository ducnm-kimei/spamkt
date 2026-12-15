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
  window.history.replaceState(null, '', '/');
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const all = { all: true, branchIds: [], assigned: false, own: false };
const owner = { ...ownerMe, permissions: { ...ownerMe.permissions, 'booking.settings': all } };
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...all, all: false, branchIds: [uid(2)] } },
};
const groupName = 'Cách chọn giờ bắt đầu';
const stepName = /Theo bước của cơ sở/;
const exactName = /Giờ cụ thể/;
type Booking = components['schemas']['BookingSettingsDto'];
const template = { text: 'Tin mặc định', isDefault: true };
const defaults: Booking = {
  publicEnabled: false,
  consentTextVersion: 'v3',
  overlapPolicy: 'block',
  startMode: 'step',
  reminders: { reminder_24h: true, reminder_2h: true },
  messageTemplates: {
    received: template,
    confirmed: template,
    proposed: template,
    rejected: template,
    reminder_24h: template,
    reminder_2h: template,
  },
};
function setup({
  me = owner as typeof owner | typeof manager,
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  onRequest?: (call: Call) => Response | Promise<Response> | undefined;
} = {}) {
  let current = structuredClone(defaults);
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
    if (call.path === '/tenant/booking') {
      const response = onRequest?.(call);
      if (response) return response;
      if (call.method === 'PATCH') current = { ...current, ...call.body } as Booking;
      return json(current);
    }
    if (call.path.endsWith('/booking-settings/checklist'))
      return json({ branchId: call.path.split('/')[2], items: [] });
    if (/\/booking-settings$/.test(call.path))
      return json({
        branchId: uid(2),
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        openingHours: [],
        closures: [],
      });
    if (call.path === '/services' || /\/(services|resources|staff-skills)$/.test(call.path))
      return json({ items: [] });
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  return calls;
}
const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');
const radio = async (name: RegExp) => {
  const group = await screen.findByRole('group', { name: groupName });
  const control = await within(group).findByRole<HTMLInputElement>('radio', { name });
  await waitFor(() => expect(control.disabled).toBe(false));
  return control;
};

describe('start mode card', () => {
  it('shows the group with two radios and the step mode selected by default', async () => {
    setup();
    expect((await radio(stepName)).checked).toBe(true);
    expect((await radio(exactName)).checked).toBe(false);
    expect(screen.getByRole('heading', { name: 'Giờ bắt đầu lịch hẹn', level: 2 })).toBeTruthy();
    expect(
      within(screen.getByRole('group', { name: groupName })).getAllByRole('radio'),
    ).toHaveLength(2);
  });

  it('writes exact with one PATCH, then step again, without a dialog', async () => {
    const calls = setup();
    fireEvent.click(await radio(exactName));
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]?.body).toEqual({ startMode: 'exact' });
    expect(screen.queryByRole('dialog')).toBeNull();
    await waitFor(async () => expect((await radio(exactName)).checked).toBe(true));
    expect((await radio(stepName)).checked).toBe(false);

    fireEvent.click(await radio(stepName));
    await waitFor(() => expect(patches(calls)).toHaveLength(2));
    expect(patches(calls)[1]?.body).toEqual({ startMode: 'step' });
    await waitFor(async () => expect((await radio(stepName)).checked).toBe(true));
  });

  it('does not write when the selected radio is clicked again', async () => {
    const calls = setup();
    fireEvent.click(await radio(stepName));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(patches(calls)).toHaveLength(0);
    expect((await radio(stepName)).checked).toBe(true);
  });

  it('reports a forbidden write below the group and keeps the old selection', async () => {
    const calls = setup({
      onRequest: (call) =>
        call.method === 'PATCH' ? problem(403, 'PERMISSION_DENIED') : undefined,
    });
    fireEvent.click(await radio(exactName));
    expect(await screen.findByText('Bạn không có quyền sửa mục này.')).toBeTruthy();
    expect(patches(calls)).toHaveLength(1);
    expect((await radio(stepName)).checked).toBe(true);
    expect((await radio(exactName)).checked).toBe(false);
  });

  it('does not mount the card or call the tenant endpoint for a branch manager', async () => {
    const calls = setup({ me: manager });
    await screen.findByRole('heading', { name: 'Giờ mở cửa' });
    expect(screen.queryByRole('group', { name: groupName })).toBeNull();
    expect(calls.filter((c) => c.path === '/tenant/booking')).toHaveLength(0);
  });

  it('points each radio at its hint paragraph', async () => {
    setup();
    const step = await radio(stepName);
    const exact = await radio(exactName);
    const hintOf = (control: HTMLInputElement) =>
      control
        .getAttribute('aria-describedby')
        ?.split(' ')
        .map((id) => document.getElementById(id)?.textContent);
    expect(hintOf(step)).toEqual([expect.stringContaining('mốc cách đều')]);
    expect(hintOf(exact)).toEqual([expect.stringContaining('phút bất kỳ')]);
  });
});
