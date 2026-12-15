// @vitest-environment jsdom
import type { BookingSetupChecklist } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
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
beforeEach(() => {
  window.history.replaceState(null, '', '#booking-setup-enable');
});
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
const gaps: BookingSetupChecklist['items'] = [
  { code: 'no_opening_hours', resourceKind: null, services: [] },
  { code: 'no_service', resourceKind: null, services: [] },
  { code: 'no_resource', resourceKind: 'bed', services: [] },
  { code: 'no_doctor', resourceKind: null, services: [] },
  { code: 'no_performer', resourceKind: null, services: [] },
  { code: 'no_shift', resourceKind: null, services: [] },
];
const scopeNote =
  'Danh sách này chỉ cho biết cơ sở đã thiết lập đủ hay chưa, chưa tính ngày nghỉ phép và thời gian đặt trước tối thiểu. Giờ khách đặt được thực tế có thể ít hơn.';
const gapMessages = [
  'Chưa có giờ mở cửa.',
  'Cơ sở chưa bật dịch vụ nào.',
  'Chưa có giường đang dùng.',
  'Chưa có bác sỹ đủ kỹ năng.',
  'Chưa có người đủ kỹ năng.',
  'Chưa xếp ca cho người làm được dịch vụ trong thời gian khách được đặt.',
];
const checklistPath = (branchId = uid(2)) => `/branches/${branchId}/booking-settings/checklist`;
const toggleLabel = 'Cho khách đặt lịch trực tuyến';
const blockedMessage = 'Chưa thể bật nhận lịch, còn thiếu:';
const stepTitles = [
  'Giờ mở cửa',
  'Dịch vụ',
  'Chỗ làm việc',
  'Ai làm được dịch vụ nào',
  'Bật nhận lịch',
] as const;
const visualStepTitles = [
  '1 Giờ mở cửa',
  '2 Dịch vụ',
  '3 Chỗ làm việc',
  '4 Ai làm được dịch vụ nào',
  '5 Bật nhận lịch',
] as const;
type Booking = components['schemas']['BookingSettingsDto'];
const template = { text: 'Tin mặc định', isDefault: true };

function setup({
  me = owner as typeof owner | typeof manager,
  items = [] as BookingSetupChecklist['items'],
  publicEnabled = false,
  onChecklist,
}: {
  me?: typeof owner | typeof manager;
  items?: BookingSetupChecklist['items'];
  publicEnabled?: boolean;
  onChecklist?: (call: Call) => Response | Promise<Response> | undefined;
} = {}) {
  let booking: Booking = {
    publicEnabled,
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
    if (call.path === '/tenant/booking') {
      if (call.method === 'PATCH') booking = { ...booking, ...call.body } as Booking;
      return json(booking);
    }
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
  renderScreen(<BookingSettingsPage />, client);
  return { calls, client };
}
const patches = (calls: Call[]) => calls.filter((call) => call.method === 'PATCH');
const enableStep = () => screen.getByRole('region', { name: stepTitles[4] });

describe('ordered booking setup steps', () => {
  it('shows all five numbered headings in DOM order after the checklist', async () => {
    setup({ items: gaps });
    const checklist = await screen.findByRole('heading', { name: 'Còn thiếu để nhận lịch' });
    const steps = screen
      .getAllByRole('region')
      .filter((region) => region.id.startsWith('booking-setup-'));
    const headings = steps.map((step) => within(step).getByRole('heading', { level: 2 }));
    expect(headings.map((heading) => heading.textContent)).toEqual(visualStepTitles);
    headings.forEach((heading, index) =>
      expect(heading).toBe(
        within(steps[index]!).getByRole('heading', { name: stepTitles[index]! }),
      ),
    );
    steps.forEach((step, index) =>
      expect(screen.getByRole('region', { name: stepTitles[index]! })).toBe(step),
    );
    expect(steps.map((step) => step.id)).toEqual([
      'booking-setup-hours',
      'booking-setup-services',
      'booking-setup-resources',
      'booking-setup-skills',
      'booking-setup-enable',
    ]);
    for (const step of steps) {
      expect(step.getAttribute('tabindex')).toBe('-1');
      expect(step.className).toContain('scroll-mt-24');
    }
    expect(checklist.compareDocumentPosition(steps[0]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it('disables enabling and describes every missing item with the existing repair links', async () => {
    const { calls, client } = setup({ items: gaps });
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    const step = within(enableStep());
    await step.findByText(blockedMessage);
    expect(toggle.disabled).toBe(true);
    const list = step.getByRole('list');
    expect(within(list).getAllByRole('listitem')).toHaveLength(gaps.length);
    expect(step.getByText(scopeNote)).toBeTruthy();
    expect(within(list).queryByText(scopeNote)).toBeNull();
    gapMessages.forEach((message) => expect(within(list).getByText(message)).toBeTruthy());
    expect(
      within(list)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual([
      '#booking-setup-hours',
      '#booking-setup-services',
      '#booking-setup-resources',
      '#booking-setup-skills',
      '#booking-setup-skills',
      `/lich-lam-viec?branch=${uid(2)}`,
    ]);
    const description = toggle
      .getAttribute('aria-describedby')!
      .split(' ')
      .map((id) => document.getElementById(id)?.textContent)
      .join(' ');
    expect(description).toContain(blockedMessage);
    expect(description).toContain(scopeNote);
    gapMessages.forEach((message) => expect(description).toContain(message));
    expect(description).toContain('Điều kiện nhận lịch được tính cho cơ sở đang chọn.');
    fireEvent.click(toggle);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(patches(calls)).toHaveLength(0);
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(calls.filter((call) => call.path === checklistPath())).toHaveLength(1);
  });

  it('enables with the existing confirmation and PATCH when the checklist is empty', async () => {
    const { calls, client } = setup();
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(toggle.disabled).toBe(false);
    expect(within(enableStep()).queryByText(blockedMessage)).toBeNull();
    expect(within(enableStep()).queryByText(scopeNote)).toBeNull();
    fireEvent.click(toggle);
    const dialog = await screen.findByRole('dialog', { name: 'Bật đặt lịch trực tuyến?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Bật' }));
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
    expect(patches(calls).map(({ path, body }) => ({ path, body }))).toEqual([
      { path: '/tenant/booking', body: { publicEnabled: true } },
    ]);
    await waitFor(() => {
      expect(client.isFetching()).toBe(0);
      expect(calls.filter((call) => call.path === checklistPath())).toHaveLength(2);
    });
  });

  it('always allows an enabled switch to be turned off despite missing setup', async () => {
    const { calls, client } = setup({ items: gaps, publicEnabled: true });
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(patches(calls).map(({ path, body }) => ({ path, body }))).toEqual([
      { path: '/tenant/booking', body: { publicEnabled: false } },
    ]);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('keeps automatic message templates in a collapsed details section at the end', async () => {
    setup();
    const summary = await screen.findByText('Nâng cao: tin nhắn tự động');
    expect(summary.tagName).toBe('SUMMARY');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    expect(enableStep().compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(details.parentElement?.lastElementChild).toBe(details);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(within(details).getByRole('heading', { name: 'Mẫu tin tự động' })).toBeTruthy();
  });

  it('explains staff skills and correctly restricts doctor-required services', async () => {
    setup();
    const step = await screen.findByRole('region', { name: stepTitles[3] });
    expect(within(step).getByRole('heading', { name: stepTitles[3], level: 2 })).toBeTruthy();
    expect(
      within(step).getByText(
        'Mỗi người chỉ nhận lịch cho dịch vụ có trong danh sách kỹ năng của họ. Chỉ bác sỹ mới làm được dịch vụ cần bác sỹ.',
      ),
    ).toBeTruthy();
    expect(within(step).getAllByRole('heading')).toHaveLength(1);
  });

  it('hides step five and automatic templates for branch-only booking permissions', async () => {
    const { calls, client } = setup({ me: manager });
    await screen.findByRole('heading', { name: stepTitles[0] });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(screen.queryByRole('region', { name: stepTitles[4] })).toBeNull();
    expect(screen.queryByRole('switch', { name: toggleLabel })).toBeNull();
    expect(screen.queryByText('Nâng cao: tin nhắn tự động')).toBeNull();
    expect(screen.queryByText('Mẫu tin tự động')).toBeNull();
    expect(calls.some((call) => call.path === '/tenant/booking')).toBe(false);
  });

  it('blocks enabling while the checklist is pending, then enables an empty result', async () => {
    let finish!: (response: Response) => void;
    const { calls } = setup({
      onChecklist: () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    });
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    expect(within(enableStep()).getByText('Đang kiểm tra điều kiện…')).toBeTruthy();
    expect(toggle.disabled).toBe(true);
    expect(within(enableStep()).queryByText(blockedMessage)).toBeNull();
    fireEvent.click(toggle);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(patches(calls)).toHaveLength(0);
    await act(async () => finish(json({ branchId: uid(2), items: [] })));
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(within(enableStep()).queryByText('Đang kiểm tra điều kiện…')).toBeNull();
  });

  it('blocks enabling after a checklist error and retries to unlock it', async () => {
    let failed = true;
    let finishRetry!: (response: Response) => void;
    const { calls, client } = setup({
      onChecklist: () =>
        failed
          ? json({}, 500)
          : new Promise<Response>((resolve) => {
              finishRetry = resolve;
            }),
    });
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    const step = within(enableStep());
    expect(step.getByText('Không kiểm tra được điều kiện nhận lịch.')).toBeTruthy();
    expect(step.queryByText('Đang kiểm tra điều kiện…')).toBeNull();
    expect(step.queryByText(blockedMessage)).toBeNull();
    expect(toggle.disabled).toBe(true);
    fireEvent.click(toggle);
    expect(screen.queryByRole('dialog')).toBeNull();
    failed = false;
    fireEvent.click(step.getByRole('button', { name: 'Thử lại' }));
    await step.findByText('Đang kiểm tra điều kiện…');
    await waitFor(() =>
      expect(calls.filter((call) => call.path === checklistPath())).toHaveLength(2),
    );
    expect(toggle.disabled).toBe(true);
    expect(step.queryByText('Không kiểm tra được điều kiện nhận lịch.')).toBeNull();
    await act(async () => finishRetry(json({ branchId: uid(2), items: [] })));
    await waitFor(() => expect(toggle.disabled).toBe(false));
    expect(step.queryByText('Không kiểm tra được điều kiện nhận lịch.')).toBeNull();
    expect(patches(calls)).toHaveLength(0);
  });

  it('blocks enabling until the selected branch checklist has loaded', async () => {
    let release!: (response: Response) => void;
    let branchThreeRequests = 0;
    const { client } = setup({
      onChecklist: (call) => {
        if (call.path !== checklistPath(uid(3))) return undefined;
        branchThreeRequests += 1;
        return new Promise<Response>((resolve) => {
          release = resolve;
        });
      },
    });
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(toggle.disabled).toBe(false);
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' }), {
      target: { value: uid(3) },
    });
    expect(toggle.disabled).toBe(true);
    await waitFor(() => expect(branchThreeRequests).toBe(1));
    expect(toggle.disabled).toBe(true);
    await act(async () => release(json({ branchId: uid(3), items: [] })));
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' }), {
      target: { value: uid(2) },
    });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(toggle.disabled).toBe(false);
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' }), {
      target: { value: uid(3) },
    });
    expect(toggle.disabled).toBe(true);
    await waitFor(() => expect(branchThreeRequests).toBe(2));
    expect(toggle.disabled).toBe(true);
    await act(async () => release(json({ branchId: uid(3), items: [] })));
    await waitFor(() => expect(toggle.disabled).toBe(false));
  });

  it.each(['pending', 'error'] as const)(
    'allows turning booking off while the checklist is %s',
    async (status) => {
      const pending: Array<(response: Response) => void> = [];
      const { calls, client } = setup({
        publicEnabled: true,
        onChecklist: () =>
          status === 'pending'
            ? new Promise<Response>((resolve) => {
                pending.push(resolve);
              })
            : json({}, 500),
      });
      const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
      await within(enableStep()).findByText(
        status === 'pending'
          ? 'Đang kiểm tra điều kiện…'
          : 'Không kiểm tra được điều kiện nhận lịch.',
      );
      expect(toggle.disabled).toBe(false);
      fireEvent.click(toggle);
      await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
      expect(patches(calls).map(({ path, body }) => ({ path, body }))).toEqual([
        { path: '/tenant/booking', body: { publicEnabled: false } },
      ]);
      expect(screen.queryByRole('dialog')).toBeNull();
      await waitFor(() =>
        expect(calls.filter((call) => call.path === checklistPath())).toHaveLength(2),
      );
      if (status === 'pending') {
        await act(async () => {
          pending.forEach((resolve) => resolve(json({ branchId: uid(2), items: [] })));
        });
      }
      await waitFor(() => expect(client.isFetching()).toBe(0));
    },
  );

  it('uses the checklist of the selected branch for enabling', async () => {
    const { client } = setup({
      onChecklist: (call) =>
        json({
          branchId: call.path.split('/')[2],
          items: call.path === checklistPath(uid(3)) ? [gaps[1]!] : [],
        }),
    });
    const toggle = await screen.findByRole<HTMLButtonElement>('switch', { name: toggleLabel });
    await waitFor(() => expect(client.isFetching()).toBe(0));
    expect(toggle.disabled).toBe(false);
    fireEvent.change(screen.getByRole('combobox', { name: 'Cơ sở đang cấu hình' }), {
      target: { value: uid(3) },
    });
    await within(enableStep()).findByText(gapMessages[1]!);
    expect(toggle.disabled).toBe(true);
    expect(within(enableStep()).queryByText(gapMessages[0]!)).toBeNull();
  });
});
