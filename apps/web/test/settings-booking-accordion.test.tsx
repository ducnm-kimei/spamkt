// @vitest-environment jsdom
import type { BookingSetupChecklist } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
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
  window.history.replaceState(null, '', '/');
});

const all = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'booking.settings': all, 'shift.view': all },
};
const manager = {
  ...managerMe,
  permissions: { 'booking.settings': { ...all, all: false, branchIds: [uid(2)] } },
};
const stepTitles = [
  'Giờ mở cửa',
  'Dịch vụ',
  'Chỗ làm việc',
  'Ai làm được dịch vụ nào',
  'Bật nhận lịch',
] as const;
const template = { text: 'Tin mặc định', isDefault: true };

function setup({
  me = owner as typeof owner | typeof manager,
  items = [] as BookingSetupChecklist['items'],
  onChecklist,
}: {
  me?: typeof owner | typeof manager;
  items?: BookingSetupChecklist['items'];
  onChecklist?: (call: Call) => Response | Promise<Response> | undefined;
} = {}) {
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
    if (call.path === '/tenant/booking')
      return json({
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
      });
    if (call.path.endsWith('/booking-settings/checklist')) {
      return onChecklist?.(call) ?? json({ branchId: call.path.split('/')[2], items });
    }
    if (call.path.endsWith('/booking-settings')) {
      return json({
        branchId: call.path.split('/')[2],
        version: 0,
        minLeadMinutes: 60,
        maxAdvanceDays: 14,
        slotStepMinutes: 15,
        openingHours: [],
        closures: [],
      });
    }
    if (call.path === '/services' || /\/(services|resources|staff-skills)$/.test(call.path)) {
      return json({ items: [] });
    }
    return undefined;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = renderScreen(<BookingSettingsPage />, client);
  return { calls, client, view };
}

const headerButton = (title: string) => screen.getByRole('button', { name: title });
const panel = (id: string) => document.getElementById(`${id}-panel`)!;
const rendered = () => screen.findByRole('heading', { name: stepTitles[0] });
const stepOrder = ['hours', 'services', 'resources', 'skills', 'enable'] as const;
const expanded = () =>
  stepOrder.map(
    (id) =>
      document
        .getElementById(`booking-setup-${id}`)
        ?.querySelector('button')
        ?.getAttribute('aria-expanded') ?? null,
  );

function stubFrames() {
  const callbacks = new Map<number, FrameRequestCallback>();
  let next = 0;
  const request = vi.fn((cb: FrameRequestCallback) => {
    callbacks.set(++next, cb);
    return next;
  });
  const cancel = vi.fn((id: number) => {
    callbacks.delete(id);
  });
  vi.stubGlobal('requestAnimationFrame', request);
  vi.stubGlobal('cancelAnimationFrame', cancel);
  return {
    request,
    cancel,
    run: () => {
      const pending = [...callbacks.values()];
      callbacks.clear();
      pending.forEach((cb) => cb(0));
    },
  };
}

describe('booking setup accordion', () => {
  it('opens step one by default and keeps the other four closed', async () => {
    setup();
    await rendered();
    expect(headerButton(stepTitles[0]).getAttribute('aria-expanded')).toBe('true');
    expect(expanded()).toEqual(['true', 'false', 'false', 'false', 'false']);
    expect(panel('booking-setup-hours').hidden).toBe(false);
    expect(panel('booking-setup-services').hidden).toBe(true);
  });

  it('opens only one step at a time and allows closing every step', async () => {
    setup();
    await rendered();
    fireEvent.click(headerButton(stepTitles[1]));
    expect(headerButton(stepTitles[1]).getAttribute('aria-expanded')).toBe('true');
    expect(headerButton(stepTitles[0]).getAttribute('aria-expanded')).toBe('false');
    expect(panel('booking-setup-services').hidden).toBe(false);
    expect(panel('booking-setup-hours').hidden).toBe(true);
    expect(expanded()).toEqual(['false', 'true', 'false', 'false', 'false']);

    fireEvent.click(headerButton(stepTitles[1]));
    expect(expanded()).toEqual(['false', 'false', 'false', 'false', 'false']);
    expect(panel('booking-setup-services').hidden).toBe(true);
  });

  it('toggles a focused header with Enter and Space', async () => {
    setup();
    await rendered();
    const user = userEvent.setup();
    const button = headerButton(stepTitles[1]);
    button.focus();
    expect(document.activeElement).toBe(button);
    await user.keyboard('{Enter}');
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(panel('booking-setup-services').hidden).toBe(false);
    await user.keyboard(' ');
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(panel('booking-setup-services').hidden).toBe(true);
  });

  it('opens the step named by the URL hash and moves focus to it', async () => {
    window.history.replaceState(null, '', '#booking-setup-skills');
    setup();
    await rendered();
    expect(headerButton(stepTitles[3]).getAttribute('aria-expanded')).toBe('true');
    expect(headerButton(stepTitles[0]).getAttribute('aria-expanded')).toBe('false');
    expect(panel('booking-setup-skills').hidden).toBe(false);
    await waitFor(() => expect(document.activeElement?.id).toBe('booking-setup-skills'));
  });

  it('does not steal focus already inside the opened step when the deferred frame runs', async () => {
    window.history.replaceState(null, '', '#booking-setup-services');
    const frames = stubFrames();
    setup();
    await rendered();
    const inner = panel('booking-setup-services').querySelector<HTMLElement>(
      'button, input, select, textarea',
    );
    expect(inner).not.toBeNull();
    inner!.focus();
    expect(document.activeElement).toBe(inner);
    frames.run();
    expect(document.activeElement).toBe(inner);
  });

  it('moves focus to the step section when nothing inside it has focus', async () => {
    window.history.replaceState(null, '', '#booking-setup-services');
    const frames = stubFrames();
    setup();
    await rendered();
    frames.run();
    expect(document.activeElement?.id).toBe('booking-setup-services');
  });

  it('cancels the pending frame when the page unmounts', async () => {
    window.history.replaceState(null, '', '#booking-setup-services');
    const frames = stubFrames();
    const { view } = setup();
    await rendered();
    const last = frames.request.mock.results.at(-1)!.value as number;
    view.unmount();
    expect(frames.cancel).toHaveBeenCalledWith(last);
  });

  it('follows hashchange after mount', async () => {
    setup();
    await rendered();
    expect(headerButton(stepTitles[2]).getAttribute('aria-expanded')).toBe('false');
    act(() => {
      window.location.hash = '#booking-setup-resources';
      window.dispatchEvent(new HashChangeEvent('hashchange'));
    });
    expect(headerButton(stepTitles[2]).getAttribute('aria-expanded')).toBe('true');
    expect(panel('booking-setup-resources').hidden).toBe(false);
  });

  it.each(['#booking-setup-enable', '#bogus'])(
    'falls back to step one for %s when that step is unavailable',
    async (hash) => {
      window.history.replaceState(null, '', hash);
      setup({ me: manager });
      await rendered();
      expect(screen.queryByRole('heading', { name: stepTitles[4] })).toBeNull();
      expect(headerButton(stepTitles[0]).getAttribute('aria-expanded')).toBe('true');
      expect(expanded()).toEqual(['true', 'false', 'false', 'false', null]);
    },
  );

  it('shows checklist status badges per step once the checklist loads', async () => {
    setup({
      items: [
        { code: 'no_opening_hours', resourceKind: null, services: [] },
        { code: 'no_doctor', resourceKind: null, services: [] },
      ],
    });
    await waitFor(() =>
      expect(screen.getByRole('region', { name: stepTitles[0] }).textContent).toContain(
        'Còn thiếu',
      ),
    );
    const badgeText = (title: string) =>
      within(screen.getByRole('region', { name: title }))
        .queryAllByText(/^(Còn thiếu|Đã xong)$/)
        .map((badge) => badge.textContent);
    expect(badgeText(stepTitles[0])).toEqual(['Còn thiếu']);
    expect(badgeText(stepTitles[1])).toEqual(['Đã xong']);
    expect(badgeText(stepTitles[2])).toEqual(['Đã xong']);
    expect(badgeText(stepTitles[3])).toEqual(['Còn thiếu']);
    expect(badgeText(stepTitles[4])).toEqual([]);
  });

  it('shows no status badges while the checklist is pending', async () => {
    setup({ onChecklist: () => new Promise<Response>(() => {}) });
    await rendered();
    const regions = stepTitles
      .slice(0, 4)
      .map((title) => screen.getByRole('region', { name: title }));
    for (const region of regions) expect(region.textContent).not.toMatch(/Còn thiếu|Đã xong/);
  });

  it('keeps draft edits when switching steps without refetching booking settings', async () => {
    const { calls, client } = setup();
    await rendered();
    const input = await screen.findByLabelText<HTMLInputElement>('Đặt trước tối thiểu (phút)');
    await waitFor(() => expect(client.isFetching()).toBe(0));
    fireEvent.change(input, { target: { value: '120' } });
    expect(input.value).toBe('120');
    fireEvent.click(headerButton(stepTitles[1]));
    expect(panel('booking-setup-hours').hidden).toBe(true);
    fireEvent.click(headerButton(stepTitles[0]));
    expect(panel('booking-setup-hours').hidden).toBe(false);
    const again = screen.getByLabelText<HTMLInputElement>('Đặt trước tối thiểu (phút)');
    expect(again).toBe(input);
    expect(again.value).toBe('120');
    expect(
      calls.filter(
        (call) => call.method === 'GET' && call.path === `/branches/${uid(2)}/booking-settings`,
      ),
    ).toHaveLength(1);
  });

  it('clears an available hash when toggling a header so the same link can fire again', async () => {
    window.history.replaceState(null, '', '#booking-setup-hours');
    setup();
    await rendered();
    expect(headerButton(stepTitles[0]).getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(headerButton(stepTitles[0]));
    expect(headerButton(stepTitles[0]).getAttribute('aria-expanded')).toBe('false');
    expect(window.location.hash).toBe('');
  });
});
