// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SchedulePage } from '../components/shifts/schedule-page';
import type { Me } from '../lib/auth/use-me';
import type { ShiftTemplate } from '../lib/shift/templates';
import { json, polyfillDialog, renderScreen, uid, type Call } from './helpers/api-harness';
import { mockApi } from './helpers/api-harness';

const mocks = vi.hoisted(() => ({ search: 'tab=tuan&date=2026-11-25' }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BRANCH = uid(2);
const AN = uid(10);
const scope = { all: false, branchIds: [BRANCH], assigned: false, own: false };
const me = (manage: boolean): Me => ({
  user: { id: uid(1), fullName: 'Chủ', email: null, phoneMasked: null },
  isOwner: false,
  memberships: [],
  branches: [{ id: BRANCH, name: 'Cơ sở Q1' }],
  permissions: { 'shift.view': scope, ...(manage ? { 'shift.manage': scope } : {}) },
});
const MON = '2026-11-23';
const seg = (
  n: number,
  startH: number,
  endH: number,
  version = 3,
  templateId: string | null = null,
) => ({
  id: uid(n),
  branchId: BRANCH,
  userId: AN,
  workDate: MON,
  startsAt: `${MON}T${String(startH - 7).padStart(2, '0')}:00:00.000Z`,
  endsAt: `${MON}T${String(endH - 7).padStart(2, '0')}:00:00.000Z`,
  templateId,
  version,
});
const morning = {
  id: uid(40),
  branchId: BRANCH,
  name: 'Ca sáng',
  segments: [{ startsLocal: '08:00', endsLocal: '12:00' }],
  version: 1,
  status: 'active' as const,
};
const archived = { ...morning, id: uid(41), name: 'Ca cũ', status: 'archived' as const };
const afternoon = {
  ...morning,
  id: uid(42),
  name: 'Ca chiều',
  segments: [{ startsLocal: '13:00', endsLocal: '17:00' }],
};
const overlapping = {
  ...morning,
  id: uid(43),
  name: 'Ca giữa ngày',
  segments: [{ startsLocal: '10:00', endsLocal: '14:00' }],
};
const split = {
  ...morning,
  id: uid(44),
  name: 'Ca chia buổi',
  segments: [
    { startsLocal: '08:00', endsLocal: '10:00' },
    { startsLocal: '11:00', endsLocal: '12:00' },
  ],
};

function setup({
  manage = true,
  items = [] as ReturnType<typeof seg>[],
  templates = [morning, afternoon, archived],
  onRequest,
}: {
  manage?: boolean;
  items?: ReturnType<typeof seg>[];
  templates?: ShiftTemplate[];
  onRequest?: (call: Call) => Response | undefined;
} = {}) {
  const calls = mockApi((call) => {
    if (call.path === '/me') return json(me(manage));
    const custom = onRequest?.(call);
    if (custom) return custom;
    if (call.method === 'GET' && call.path === `/branches/${BRANCH}/shifts`)
      return json({
        items,
        performers: [{ userId: AN, displayName: 'An Nguyễn', isDoctor: false, isPerformer: true }],
        performersTruncated: false,
      });
    if (call.method === 'GET' && call.path === `/branches/${BRANCH}/shift-templates`)
      return json({ items: templates, suggestable: false });
    if (call.method === 'GET') return json({ items: [], truncated: false });
    return undefined;
  });
  renderScreen(<SchedulePage me={me(manage)} />);
  return calls;
}
const writes = (calls: Call[]) => calls.filter((c) => c.method === 'PUT' || c.method === 'POST');
const shiftGets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/branches/${BRANCH}/shifts`);
const problemBody = (status: number, code: string, details?: object) =>
  json(
    { type: 'about:blank', title: 'x', status, code, instance: '/', requestId: 'r', details },
    status,
  );

async function openDialog() {
  fireEvent.click(await screen.findByRole('button', { name: /Xếp ca cho An Nguyễn ngày 23\/11/ }));
  await screen.findByText('Ca sáng');
}

describe('assign shift', () => {
  it('assigns a template on an empty day with version 0', async () => {
    const calls = setup({
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 1, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    fireEvent.click(screen.getByLabelText(/Ca sáng/));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      method: 'PUT',
      path: `/branches/${BRANCH}/shifts/${AN}/${MON}`,
      body: { version: 0, templateIds: [morning.id] },
    });
  });

  it('sends both morning and afternoon template ids', async () => {
    const calls = setup({
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 1, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    const group = screen.getByRole('group', { name: 'Chọn ca' });
    fireEvent.click(within(group).getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(within(group).getByRole('checkbox', { name: /Ca chiều/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({
      version: 0,
      templateIds: [morning.id, afternoon.id],
    });
  });

  it('disables save until a template or day off is checked', async () => {
    const calls = setup();
    await openDialog();
    const save = screen.getByRole('button', { name: 'Lưu ca' }) as HTMLButtonElement;
    const morningChoice = screen.getByRole('checkbox', { name: /Ca sáng/ });
    expect(save.disabled).toBe(true);
    fireEvent.click(morningChoice);
    expect(save.disabled).toBe(false);
    fireEvent.click(morningChoice);
    expect(save.disabled).toBe(true);
    const dayOff = screen.getByRole('checkbox', { name: 'Nghỉ (xóa ca)' });
    fireEvent.click(dayOff);
    expect(save.disabled).toBe(false);
    fireEvent.click(dayOff);
    expect(save.disabled).toBe(true);
    expect(writes(calls)).toHaveLength(0);
  });

  it('selects a non-overlapping full day and still lets the user uncheck a template', async () => {
    const calls = setup({
      templates: [afternoon, overlapping, morning, archived],
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 1, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    const dayOff = screen.getByRole('checkbox', { name: 'Nghỉ (xóa ca)' }) as HTMLInputElement;
    fireEvent.click(dayOff);
    fireEvent.click(screen.getByRole('button', { name: 'Chọn đủ ngày' }));
    const morningChoice = screen.getByRole('checkbox', { name: /Ca sáng/ }) as HTMLInputElement;
    const afternoonChoice = screen.getByRole('checkbox', { name: /Ca chiều/ }) as HTMLInputElement;
    expect(morningChoice.checked).toBe(true);
    expect(afternoonChoice.checked).toBe(true);
    expect(
      (screen.getByRole('checkbox', { name: /Ca giữa ngày/ }) as HTMLInputElement).checked,
    ).toBe(false);
    expect(dayOff.checked).toBe(false);
    fireEvent.click(afternoonChoice);
    expect(afternoonChoice.checked).toBe(false);
    expect(morningChoice.checked).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Chọn đủ ngày' }));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({
      version: 0,
      templateIds: [morning.id, afternoon.id],
    });
  });

  it('only lists active templates', async () => {
    setup();
    await openDialog();
    expect(screen.queryByText('Ca cũ')).toBeNull();
  });

  it('limits selection to six templates and lets the user change that selection', async () => {
    const extraTemplates = Array.from({ length: 6 }, (_, index) => ({
      ...morning,
      id: uid(60 + index),
      name: `Ca thêm ${index + 1}`,
      segments: [{ startsLocal: `${12 + index}:00`, endsLocal: `${13 + index}:00` }],
    }));
    setup({ templates: [morning, ...extraTemplates] });
    await openDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    for (const item of extraTemplates.slice(0, 5))
      fireEvent.click(screen.getByRole('checkbox', { name: new RegExp(item.name) }));
    const last = screen.getByRole('checkbox', { name: /Ca thêm 6/ }) as HTMLInputElement;
    expect(last.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    expect(last.disabled).toBe(false);
    fireEvent.click(last);
    expect(last.checked).toBe(true);
  });

  it('day off clears all chosen templates and sends [] with the max version', async () => {
    const calls = setup({
      items: [seg(50, 8, 12, 2), seg(51, 13, 17, 3)],
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 4, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    const morningChoice = screen.getByRole('checkbox', { name: /Ca sáng/ }) as HTMLInputElement;
    const afternoonChoice = screen.getByRole('checkbox', { name: /Ca chiều/ }) as HTMLInputElement;
    fireEvent.click(morningChoice);
    fireEvent.click(afternoonChoice);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Nghỉ (xóa ca)' }));
    expect(morningChoice.checked).toBe(false);
    expect(afternoonChoice.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({ version: 3, templateIds: [] });
  });

  it('checking a template unchecks day off', async () => {
    const calls = setup({
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 1, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    const dayOff = screen.getByRole('checkbox', { name: 'Nghỉ (xóa ca)' }) as HTMLInputElement;
    fireEvent.click(dayOff);
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca chiều/ }));
    expect(dayOff.checked).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({ version: 0, templateIds: [afternoon.id] });
  });

  it('prefills this person and day, deduplicates template segments, and resets cancelled edits', async () => {
    const calls = setup({
      templates: [morning, afternoon, split, archived],
      items: [
        seg(50, 8, 10, 2, split.id),
        seg(51, 11, 12, 3, split.id),
        seg(52, 13, 17, 4, afternoon.id),
        { ...seg(53, 8, 12, 1, morning.id), userId: uid(11) },
        {
          ...seg(54, 8, 12, 1, morning.id),
          workDate: '2026-11-24',
          startsAt: '2026-11-24T01:00:00.000Z',
          endsAt: '2026-11-24T05:00:00.000Z',
        },
      ],
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 5, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    expect((screen.getByRole('checkbox', { name: /Ca sáng/ }) as HTMLInputElement).checked).toBe(
      false,
    );
    expect((screen.getByRole('checkbox', { name: /Ca chiều/ }) as HTMLInputElement).checked).toBe(
      true,
    );
    const splitChoice = screen.getByRole('checkbox', { name: /Ca chia buổi/ }) as HTMLInputElement;
    expect(splitChoice.checked).toBe(true);
    fireEvent.click(splitChoice);
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    await openDialog();
    expect(
      (screen.getByRole('checkbox', { name: /Ca chia buổi/ }) as HTMLInputElement).checked,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({ version: 4, templateIds: [split.id, afternoon.id] });
  });

  it('warns about overlapping choices and blocks save until one is unchecked', async () => {
    const calls = setup({ templates: [morning, overlapping, afternoon] });
    await openDialog();
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca giữa ngày/ }));
    const warning = screen.getByText('Các ca đã chọn bị trùng giờ. Vui lòng bỏ chọn ca trùng.');
    expect(warning.closest('[role="status"]')).not.toBeNull();
    const save = screen.getByRole('button', { name: 'Lưu ca' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
    fireEvent.click(save);
    expect(writes(calls)).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca giữa ngày/ }));
    expect(
      screen.queryByText('Các ca đã chọn bị trùng giờ. Vui lòng bỏ chọn ca trùng.'),
    ).toBeNull();
    expect(save.disabled).toBe(false);
  });

  it('SHIFT_OVERLAP keeps the dialog open and lists the dates', async () => {
    const calls = setup({
      onRequest: (c) =>
        c.method === 'PUT'
          ? problemBody(409, 'SHIFT_OVERLAP', { dates: ['2026-11-24', '2026-11-26'] })
          : undefined,
    });
    await openDialog();
    const before = shiftGets(calls).length;
    fireEvent.click(screen.getByLabelText(/Ca sáng/));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await screen.findByText('Trùng ca ở cơ sở khác vào các ngày: 24/11, 26/11');
    expect(screen.getByRole('button', { name: 'Lưu ca' })).toBeTruthy();
    expect((screen.getByLabelText(/Ca sáng/) as HTMLInputElement).checked).toBe(true);
    expect(shiftGets(calls).length).toBe(before);
  });

  it('VERSION_CONFLICT refetches once and shows the banner', async () => {
    const calls = setup({
      onRequest: (c) => (c.method === 'PUT' ? problemBody(409, 'VERSION_CONFLICT') : undefined),
    });
    await openDialog();
    const before = shiftGets(calls).length;
    fireEvent.click(screen.getByLabelText(/Ca sáng/));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    const notice = await screen.findByText('Ca vừa được người khác sửa, đã tải lại.');
    expect(notice.closest('[role="status"]')).not.toBeNull();
    await waitFor(() => expect(shiftGets(calls).length).toBe(before + 1));
  });

  it('archived template (422) shows a message and refetches templates', async () => {
    const calls = setup({
      onRequest: (c) => (c.method === 'PUT' ? problemBody(422, 'TEMPLATE_ARCHIVED') : undefined),
    });
    await openDialog();
    const templateGets = () =>
      calls.filter((c) => c.method === 'GET' && c.path === `/branches/${BRANCH}/shift-templates`)
        .length;
    const before = templateGets();
    fireEvent.click(screen.getByLabelText(/Ca sáng/));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await screen.findByText(/đã được lưu trữ/);
    await waitFor(() => expect(templateGets()).toBeGreaterThan(before));
  });

  it('a 403 closes the dialog and hides the actions without crashing', async () => {
    setup({
      onRequest: (c) => (c.method === 'PUT' ? problemBody(403, 'PERMISSION_DENIED') : undefined),
    });
    await openDialog();
    fireEvent.click(screen.getByLabelText(/Ca sáng/));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Xếp ca' })).toBeNull());
    expect(screen.queryByRole('button', { name: /Xếp ca cho/ })).toBeNull();
  });
});

describe('week actions', () => {
  const copyOk = { created: 3, skipped: [], affectedAppointmentIds: [] };
  const post = (c: Call) => c.method === 'POST';

  it('repeat 12 sends repeatWeeks 12; 13 disables the confirm', async () => {
    const calls = setup({ onRequest: (c) => (post(c) ? json(copyOk) : undefined) });
    const select = (await screen.findByLabelText('Số tuần lặp lại')) as HTMLSelectElement;
    fireEvent.change(select, { target: { value: '13' } });
    expect((screen.getByRole('button', { name: /Lặp lại/ }) as HTMLButtonElement).disabled).toBe(
      true,
    );
    fireEvent.change(select, { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Lặp lại 12 tuần' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]).toMatchObject({
      path: `/branches/${BRANCH}/shifts/copy-week`,
      body: { sourceWeekStart: MON, repeatWeeks: 12 },
    });
  });

  it('copy previous week uses the Monday before, once', async () => {
    const calls = setup({ onRequest: (c) => (post(c) ? json(copyOk) : undefined) });
    fireEvent.click(await screen.findByRole('button', { name: 'Sao chép tuần trước' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({ sourceWeekStart: '2026-11-16', repeatWeeks: 1 });
  });

  it('shows skipped dates and a warning without appointment ids', async () => {
    setup({
      onRequest: (c) =>
        post(c)
          ? json({
              created: 2,
              skipped: [{ userId: AN, workDate: '2026-11-24', reason: 'already_has_shift' }],
              affectedAppointmentIds: [uid(90), uid(91)],
            })
          : undefined,
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Sao chép tuần trước' }));
    await screen.findByText('Đã bỏ qua vì đã có ca: 24/11');
    await screen.findByText('2 lịch hẹn có thể bị ảnh hưởng, xem ở Cần xử lý');
    expect(document.body.textContent).not.toContain(uid(90));
  });
});

describe('without shift.manage', () => {
  it('shows no action and never writes', async () => {
    const calls = setup({ manage: false, items: [seg(50, 8, 12)] });
    expect((await screen.findAllByText('An Nguyễn')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Xếp ca' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Xếp ca cho/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Sao chép tuần trước' })).toBeNull();
    expect(writes(calls)).toHaveLength(0);
  });
});

describe('bulk dialog entry point', () => {
  const bulk = () => screen.findByRole('dialog', { name: 'Xếp ca hàng loạt' });
  const dayChips = (dialog: HTMLElement) =>
    within(dialog)
      .getAllByRole('button')
      .filter((b) => b.hasAttribute('aria-pressed'));

  it('tab Tuần: the button opens the bulk dialog with 7 days and all staff', async () => {
    setup();
    fireEvent.click(await screen.findByRole('button', { name: 'Xếp ca' }));
    const dialog = await bulk();
    const chips = dayChips(dialog);
    expect(chips).toHaveLength(7);
    expect(chips.every((b) => b.getAttribute('aria-pressed') === 'true')).toBe(true);
    expect(within(dialog).getByLabelText(/Tất cả nhân viên \(1\)/)).toHaveProperty('checked', true);
    expect(screen.queryByRole('dialog', { name: /Xếp ca cho/ })).toBeNull();
  });

  it('tab Ngày: the button is visible, only the viewed date is selected, no copy controls', async () => {
    mocks.search = 'tab=ngay&date=2026-11-25';
    try {
      setup();
      fireEvent.click(await screen.findByRole('button', { name: 'Xếp ca' }));
      const dialog = await bulk();
      const on = dayChips(dialog).filter((b) => b.getAttribute('aria-pressed') === 'true');
      expect(on).toHaveLength(1);
      expect(on[0]?.textContent).toContain('25/11');
      expect(screen.queryByRole('button', { name: 'Sao chép tuần trước' })).toBeNull();
    } finally {
      mocks.search = 'tab=tuan&date=2026-11-25';
    }
  });

  it('tab Theo người: 7 days and only the selected person', async () => {
    mocks.search = 'tab=nguoi&date=2026-11-25';
    try {
      setup();
      fireEvent.click(await screen.findByRole('button', { name: 'Xếp ca' }));
      const dialog = await bulk();
      expect(dayChips(dialog)).toHaveLength(7);
      expect(within(dialog).getByLabelText(/Chọn nhân viên/)).toHaveProperty('checked', true);
    } finally {
      mocks.search = 'tab=tuan&date=2026-11-25';
    }
  });
});
