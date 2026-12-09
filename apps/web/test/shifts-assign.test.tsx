// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { SchedulePage } from '../components/shifts/schedule-page';
import type { Me } from '../lib/auth/use-me';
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
const seg = (n: number, startH: number, endH: number, version = 3) => ({
  id: uid(n),
  branchId: BRANCH,
  userId: AN,
  workDate: MON,
  startsAt: `${MON}T${String(startH - 7).padStart(2, '0')}:00:00.000Z`,
  endsAt: `${MON}T${String(endH - 7).padStart(2, '0')}:00:00.000Z`,
  templateId: null,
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

function setup({
  manage = true,
  items = [] as ReturnType<typeof seg>[],
  onRequest,
}: {
  manage?: boolean;
  items?: ReturnType<typeof seg>[];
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
      return json({ items: [morning, archived], suggestable: false });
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

  it('only lists active templates', async () => {
    setup();
    await openDialog();
    expect(screen.queryByText('Ca cũ')).toBeNull();
  });

  it('"Nghỉ" on a two-segment day sends null with the max version', async () => {
    const calls = setup({
      items: [seg(50, 8, 12, 2), seg(51, 13, 17, 3)],
      onRequest: (c) =>
        c.method === 'PUT' ? json({ version: 4, affectedAppointmentIds: [] }) : undefined,
    });
    await openDialog();
    fireEvent.click(screen.getByLabelText('Nghỉ (xóa ca)'));
    fireEvent.click(screen.getByRole('button', { name: 'Lưu ca' }));
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toEqual({ version: 3, templateIds: [] });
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
    await screen.findByText('Ca vừa được người khác sửa, đã tải lại.');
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
