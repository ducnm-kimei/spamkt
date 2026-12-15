// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import type { components } from '../lib/api/schema';
import { useTenantBooking } from '../lib/booking/tenant-booking';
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
  window.history.replaceState(null, '', '#booking-setup-enable');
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
  permissions: {
    'booking.settings': { ...all, all: false, branchIds: [uid(2)] },
  },
};
const title = 'Cho khách đặt lịch trực tuyến';
const stepTitle = 'Bật nhận lịch';
const consentLabel = 'Phiên bản văn bản đồng ý';
const consentRequired = 'Cần nhập phiên bản văn bản đồng ý trước khi bật.';
const versionInvalid = 'Chỉ chữ, số, . _ - và tối đa 40 ký tự.';
const warning =
  'Chưa trừ ca làm và ngày nghỉ của nhân viên (có ở bản sau); Quản lý có thể phải đề xuất giờ khác khi người làm vắng.';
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
  data = defaults,
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  data?: Booking;
  onRequest?: (call: Call) => Response | Promise<Response> | undefined;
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
const toggle = async () => {
  const control = await screen.findByRole<HTMLButtonElement>('switch', { name: title });
  await waitFor(() => expect(control.disabled).toBe(false));
  return control;
};
const changeVersion = (value: string) =>
  fireEvent.change(screen.getByLabelText(consentLabel), { target: { value } });
const saveVersion = () => fireEvent.click(screen.getByRole('button', { name: 'Lưu phiên bản' }));
async function ask() {
  fireEvent.click(await toggle());
  return screen.findByRole('dialog', { name: 'Bật đặt lịch trực tuyến?' });
}
async function confirm() {
  const dialog = await ask();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Bật' }));
}
function expectFieldError(message: string) {
  const input = screen.getByLabelText(consentLabel);
  expect(input.getAttribute('aria-invalid')).toBe('true');
  const descriptions = input.getAttribute('aria-describedby')!.split(' ');
  expect(
    descriptions.some((id) => document.getElementById(id)?.textContent?.includes(message)),
  ).toBe(true);
}

describe('public booking toggle', () => {
  it('does not fetch when the tenant booking hook is disabled', () => {
    function DisabledBooking() {
      const query = useTenantBooking(false);
      return <p>{query.fetchStatus}</p>;
    }
    const calls = mockApi(() => undefined);
    renderScreen(<DisabledBooking />);
    expect(screen.getByText('idle')).toBeTruthy();
    expect(calls).toHaveLength(0);
  });

  it('loads the server state and prefills the saved consent version', async () => {
    const calls = setup();
    expect((await toggle()).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByLabelText<HTMLInputElement>(consentLabel).value).toBe('v3');
    expect(screen.getByText('Đang tắt')).toBeTruthy();
    expect(calls.filter((c) => c.path === '/tenant/booking')).toEqual([
      expect.objectContaining({ method: 'GET' }),
    ]);
  });

  it('requires confirmation with the exact scheduling warning and cancels without a write', async () => {
    const calls = setup();
    const dialog = await ask();
    expect(within(dialog).getByText(warning)).toBeTruthy();
    expect(patches(calls)).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches(calls)).toHaveLength(0);
    expect((await toggle()).getAttribute('aria-checked')).toBe('false');
  });

  it('enables using the saved version without resending it', async () => {
    const calls = setup();
    await confirm();
    await waitFor(() =>
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'),
    );
    expect(patches(calls).map((c) => ({ path: c.path, body: c.body }))).toEqual([
      { path: '/tenant/booking', body: { publicEnabled: true } },
    ]);
    expect(screen.getByText('Đang bật')).toBeTruthy();
  });

  it('uses the saved version if the draft is cleared before enabling', async () => {
    const calls = setup();
    await toggle();
    changeVersion('');
    await confirm();
    await waitFor(() =>
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'),
    );
    expect(patches(calls)[0]?.body).toEqual({ publicEnabled: true });
  });

  it('blocks enabling without a saved or drafted consent version', async () => {
    const calls = setup({ data: { ...defaults, consentTextVersion: null } });
    fireEvent.click(await toggle());
    expect(await screen.findByText(consentRequired)).toBeTruthy();
    expectFieldError(consentRequired);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(patches(calls)).toHaveLength(0);
  });

  it.each([null, 'v3'])(
    'enables with a changed draft when the saved version is %s',
    async (saved) => {
      const calls = setup({ data: { ...defaults, consentTextVersion: saved } });
      await toggle();
      changeVersion('v1');
      await confirm();
      await waitFor(() => expect(patches(calls)).toHaveLength(1));
      expect(patches(calls)[0]?.body).toEqual({ publicEnabled: true, consentTextVersion: 'v1' });
      await waitFor(() =>
        expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('true'),
      );
    },
  );

  it.each(['v 3!', 'a'.repeat(41)])(
    'blocks invalid version %s before saving or asking',
    async (value) => {
      const calls = setup();
      await toggle();
      changeVersion(value);
      saveVersion();
      expect(await screen.findByText(versionInvalid)).toBeTruthy();
      expectFieldError(versionInvalid);
      fireEvent.click(await toggle());
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(patches(calls)).toHaveLength(0);
    },
  );

  it.each(['v4', 'a'.repeat(40), 'v1._-'])(
    'saves valid version %s without changing the toggle',
    async (value) => {
      const calls = setup();
      await toggle();
      changeVersion(value);
      saveVersion();
      await screen.findByText('Đã lưu');
      expect(patches(calls)[0]?.body).toEqual({ consentTextVersion: value });
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
      expect(screen.getByLabelText<HTMLInputElement>(consentLabel).value).toBe(value);
    },
  );

  it('disables immediately even with an invalid unsaved version', async () => {
    const calls = setup({ data: { ...defaults, publicEnabled: true } });
    await toggle();
    changeVersion('v 3!');
    fireEvent.click(await toggle());
    await waitFor(() =>
      expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false'),
    );
    expect(patches(calls)[0]?.body).toEqual({ publicEnabled: false });
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each([
    [400, 'CONSENT_VERSION_REQUIRED', consentRequired],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền sửa mục này.'],
    [500, 'INTERNAL_ERROR', 'Có lỗi xảy ra. Hãy thử lại.'],
  ])('keeps the old state and reports server error %s %s', async (status, code, message) => {
    const calls = setup({
      onRequest: (call) => (call.method === 'PATCH' ? problem(status, code) : undefined),
    });
    await confirm();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(patches(calls)).toHaveLength(1);
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    if (code === 'CONSENT_VERSION_REQUIRED') expectFieldError(consentRequired);
  });

  it('waits for the server response and uses its returned toggle value', async () => {
    let resolve!: (response: Response) => void;
    const response = new Promise<Response>((done) => {
      resolve = done;
    });
    const calls = setup({ onRequest: (call) => (call.method === 'PATCH' ? response : undefined) });
    await confirm();
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole<HTMLButtonElement>('switch').disabled).toBe(true);
    await act(async () => resolve(json({ ...defaults, publicEnabled: false })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByRole('switch').getAttribute('aria-checked')).toBe('false');
  });

  it('does not mount the card or call the tenant endpoint for a branch manager', async () => {
    const calls = setup({ me: manager });
    await screen.findByRole('heading', { name: 'Giờ mở cửa' });
    expect(screen.queryByRole('heading', { name: stepTitle })).toBeNull();
    expect(screen.queryByRole('switch', { name: title })).toBeNull();
    expect(calls.filter((c) => c.path === '/tenant/booking')).toHaveLength(0);
  });

  it('shows the card for a custom role with all-scope booking permission', async () => {
    setup({ me: { ...manager, permissions: { 'booking.settings': all } } });
    expect(await toggle()).toBeTruthy();
    expect(screen.getByRole('heading', { name: stepTitle, level: 2 })).toBeTruthy();
  });

  it('retries a failed tenant booking load', async () => {
    let failed = false;
    const calls = setup({
      onRequest: (call) => {
        if (call.method !== 'GET' || failed) return undefined;
        failed = true;
        return problem(500, 'INTERNAL_ERROR');
      },
    });
    const failedText = 'Có lỗi xảy ra. Hãy thử lại.';
    const card = await screen.findByRole('region', { name: stepTitle });
    // Cards sharing the failed query each show it: the public step, and in the advanced
    // section the overlap and start-mode cards (the templates card words its error differently).
    expect(await within(card).findAllByText(failedText)).toHaveLength(1);
    const advanced = screen.getByText('Nâng cao: tin nhắn tự động').closest('details');
    expect(advanced).not.toBeNull();
    expect(within(advanced as HTMLElement).getAllByText(failedText)).toHaveLength(2);
    fireEvent.click(within(card).getByRole('button', { name: 'Thử lại' }));
    expect((await toggle()).getAttribute('aria-checked')).toBe('false');
    expect(calls.filter((c) => c.path === '/tenant/booking')).toHaveLength(2);
  });
});
