// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingSettingsPage } from '../components/settings/booking/booking-settings-page';
import { DEFAULT_BOOKING_TEMPLATES } from '@spamkt/shared';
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

type Booking = components['schemas']['BookingSettingsDto'];
const all = { all: true, branchIds: [], assigned: false, own: false };
const owner = { ...ownerMe, permissions: { ...ownerMe.permissions, 'booking.settings': all } };
const manager = {
  ...managerMe,
  permissions: {
    'booking.settings': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
};
const bookingDefaults: Booking = {
  publicEnabled: false,
  consentTextVersion: null,
  overlapPolicy: 'block',
  startMode: 'step',
  reminders: { reminder_24h: true, reminder_2h: true },
  messageTemplates: {
    received: { text: DEFAULT_BOOKING_TEMPLATES.received, isDefault: true },
    confirmed: { text: DEFAULT_BOOKING_TEMPLATES.confirmed, isDefault: true },
    proposed: { text: DEFAULT_BOOKING_TEMPLATES.proposed, isDefault: true },
    rejected: { text: DEFAULT_BOOKING_TEMPLATES.rejected, isDefault: true },
    reminder_24h: { text: DEFAULT_BOOKING_TEMPLATES.reminder_24h, isDefault: true },
    reminder_2h: { text: DEFAULT_BOOKING_TEMPLATES.reminder_2h, isDefault: true },
  },
};
const bookingLabel = 'Đã nhận yêu cầu';
const templateGroup = () => screen.getByRole('radiogroup');
const textarea = () =>
  screen.getByRole<HTMLTextAreaElement>('textbox', {
    name: within(templateGroup()).getByRole('radio', { checked: true }).textContent ?? '',
  });
const choose = (label: string) =>
  fireEvent.click(within(templateGroup()).getByRole('radio', { name: label }));
const save = () => fireEvent.click(screen.getByRole('button', { name: 'Lưu mẫu' }));

async function setup({
  me = owner,
  data = bookingDefaults,
  onRequest,
}: {
  me?: typeof owner | typeof manager;
  data?: Booking;
  onRequest?: (call: Call) => Response | undefined;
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
      const custom = onRequest?.(call);
      if (custom) return custom;
      if (call.method === 'PATCH') {
        const changes = call.body.messageTemplates as Record<string, string | null> | undefined;
        if (changes) {
          const next = { ...current.messageTemplates };
          for (const [key, text] of Object.entries(changes))
            next[key as keyof typeof next] =
              text === null
                ? {
                    text: DEFAULT_BOOKING_TEMPLATES[key as keyof typeof DEFAULT_BOOKING_TEMPLATES],
                    isDefault: true,
                  }
                : { text, isDefault: false };
          current = { ...current, messageTemplates: next };
        }
      }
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
    if (/\/(services|resources|staff-skills)$/.test(call.path)) return json({ items: [] });
    return undefined;
  });
  renderScreen(<BookingSettingsPage />);
  if (me.permissions['booking.settings'].all) {
    fireEvent.click(await screen.findByText('Nâng cao: tin nhắn tự động'));
  }
  return calls;
}
const patches = (calls: Call[]) => calls.filter((call) => call.method === 'PATCH');

describe('booking message templates', () => {
  it('loads the owner template settings and pre-fills the received template', async () => {
    const calls = await setup();
    await screen.findByRole('radiogroup', { name: 'Chọn mẫu' });
    expect(textarea().value).toBe(DEFAULT_BOOKING_TEMPLATES.received);
    expect(
      calls.filter((call) => call.path === '/tenant/booking').map((call) => call.method),
    ).toContain('GET');
  });

  it('shows only variables allowed for the selected template', async () => {
    await setup();
    const group = await screen.findByRole('group', { name: 'Biến (bấm để chèn)' });
    expect(within(group).getAllByRole('button')).toHaveLength(4);
    expect(within(group).queryByRole('button', { name: '{link}' })).toBeNull();
    expect(within(group).queryByRole('button', { name: '{ly_do}' })).toBeNull();
    choose('Đề xuất giờ khác');
    expect(await within(group).findByRole('button', { name: '{link}' })).toBeTruthy();
    choose('Từ chối');
    expect(await within(group).findByRole('button', { name: '{ly_do}' })).toBeTruthy();
  });

  it('inserts a variable at the current caret and retains textarea focus', async () => {
    await setup();
    const input = await screen.findByRole<HTMLTextAreaElement>('textbox', { name: bookingLabel });
    fireEvent.change(input, { target: { value: 'Dạ , ' } });
    input.focus();
    input.setSelectionRange(3, 3);
    fireEvent.click(screen.getByRole('button', { name: '{co_so}' }));
    await waitFor(() => expect(input.value).toBe('Dạ {co_so}, '));
    expect(document.activeElement).toBe(input);
    expect(input.selectionStart).toBe(10);
  });

  it.each([
    ['unknown variable', 'Có biến {abc}.', 'Có biến không hợp lệ cho mẫu này.'],
    ['empty text', '', 'Mẫu tin không được để trống.'],
    ['phone number', 'gọi 0912345678', 'Mẫu không được chứa số điện thoại.'],
    ['too long text', 'a'.repeat(1001), 'Tối đa 1000 ký tự.'],
  ])('blocks invalid %s without sending a patch', async (_case, value, message) => {
    const calls = await setup();
    fireEvent.change(await screen.findByRole('textbox', { name: bookingLabel }), {
      target: { value },
    });
    save();
    expect(await screen.findByText(message)).toBeTruthy();
    expect(patches(calls)).toHaveLength(0);
    expect(textarea().getAttribute('aria-invalid')).toBe('true');
  });

  it('accepts a template at the 1000-character limit', async () => {
    const calls = await setup();
    const value = 'a'.repeat(1000);
    fireEvent.change(await screen.findByRole('textbox', { name: bookingLabel }), {
      target: { value },
    });
    save();
    await waitFor(() => expect(patches(calls)).toHaveLength(1));
    expect(patches(calls)[0]?.body).toEqual({ messageTemplates: { received: value } });
  });

  it('saves the selected template and does not put its text in the toast or title', async () => {
    const calls = await setup();
    const secretText = 'Nội dung riêng chỉ dành cho bản mẫu';
    await screen.findByRole('radiogroup', { name: 'Chọn mẫu' });
    choose('Đã xác nhận');
    fireEvent.change(await screen.findByRole('textbox', { name: 'Đã xác nhận' }), {
      target: { value: secretText },
    });
    save();
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(patches(calls)[0]?.body).toEqual({ messageTemplates: { confirmed: secretText } });
    expect(document.querySelector('[data-slot="toast"]')?.textContent).toBe('Đã lưu×');
    expect(document.title).not.toContain(secretText);
  });

  it('restores a default after confirmation and disables restore once defaulted', async () => {
    const custom: Booking = {
      ...bookingDefaults,
      messageTemplates: {
        ...bookingDefaults.messageTemplates,
        confirmed: { text: 'Lịch của bạn đã chốt.', isDefault: false },
      },
    };
    const calls = await setup({ data: custom });
    await screen.findByRole('radiogroup', { name: 'Chọn mẫu' });
    choose('Đã xác nhận');
    fireEvent.click(await screen.findByRole('button', { name: 'Khôi phục mẫu mặc định' }));
    const dialog = await screen.findByRole('dialog', { name: 'Khôi phục mẫu mặc định?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Khôi phục mẫu mặc định' }));
    await waitFor(() => expect(textarea().value).toBe(DEFAULT_BOOKING_TEMPLATES.confirmed));
    expect(patches(calls)[0]?.body).toEqual({ messageTemplates: { confirmed: null } });
    expect(
      screen.getByRole('button', { name: 'Khôi phục mẫu mặc định' }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('cancels restoring without a patch', async () => {
    const custom: Booking = {
      ...bookingDefaults,
      messageTemplates: {
        ...bookingDefaults.messageTemplates,
        confirmed: { text: 'Nội dung tùy chỉnh.', isDefault: false },
      },
    };
    const calls = await setup({ data: custom });
    await screen.findByRole('radiogroup', { name: 'Chọn mẫu' });
    choose('Đã xác nhận');
    fireEvent.click(await screen.findByRole('button', { name: 'Khôi phục mẫu mặc định' }));
    const dialog = await screen.findByRole('dialog', { name: 'Khôi phục mẫu mặc định?' });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(patches(calls)).toHaveLength(0);
  });

  it('keeps a separate draft for each template while switching between them', async () => {
    await setup();
    fireEvent.change(await screen.findByRole('textbox', { name: bookingLabel }), {
      target: { value: 'Bản nháp đã sửa' },
    });
    choose('Đã xác nhận');
    expect(textarea().value).toBe(DEFAULT_BOOKING_TEMPLATES.confirmed);
    choose(bookingLabel);
    expect(textarea().value).toBe('Bản nháp đã sửa');
  });

  it('shows the specific server template validation error', async () => {
    await setup({
      onRequest: (call) =>
        call.method === 'PATCH' ? problem(400, 'TEMPLATE_CONTAINS_PHONE') : undefined,
    });
    fireEvent.change(await screen.findByRole('textbox', { name: bookingLabel }), {
      target: { value: 'Nội dung không chứa số.' },
    });
    save();
    expect(await screen.findByText('Mẫu không được chứa số điện thoại.')).toBeTruthy();
  });

  it('does not fetch tenant booking settings for a branch manager', async () => {
    const calls = await setup({ me: manager });
    await screen.findByRole('heading', { name: 'Giờ mở cửa' });
    expect(screen.queryByRole('heading', { name: 'Mẫu tin tự động' })).toBeNull();
    expect(calls.some((call) => call.path === '/tenant/booking')).toBe(false);
  });
});
