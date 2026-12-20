// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { BulkAssignShiftDialog } from '../components/shifts/bulk-assign-shift-dialog';
import { json, mockApi, polyfillDialog, renderScreen, uid, type Call } from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const BRANCH = uid(2);
const AN = uid(10);
const BINH = uid(11);
const CHI = uid(12);
const roster = [
  { id: AN, name: 'An Nguyễn' },
  { id: BINH, name: 'Bình Trần' },
  { id: CHI, name: 'Chi Lê' },
];
const WEEK = [
  '2026-11-23',
  '2026-11-24',
  '2026-11-25',
  '2026-11-26',
  '2026-11-27',
  '2026-11-28',
  '2026-11-29',
];
const tpl = (n: number, name: string, start: string, end: string, status = 'active') => ({
  id: uid(n),
  branchId: BRANCH,
  name,
  segments: [{ startsLocal: start, endsLocal: end }],
  version: 1,
  status,
});
const morning = tpl(40, 'Ca sáng', '08:00', '12:00');
const afternoon = tpl(42, 'Ca chiều', '13:00', '17:00');
const middle = tpl(43, 'Ca giữa ngày', '10:00', '14:00');

const problemBody = (status: number, code: string, details?: object) =>
  json(
    { type: 'about:blank', title: 'x', status, code, instance: '/', requestId: 'r', details },
    status,
  );
const bulkPuts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
const okResult = {
  appliedCells: 3,
  created: 3,
  removed: 1,
  affectedAppointmentIds: [] as string[],
};

function Host({
  defaultUserIds = null,
  onForbidden = () => undefined,
}: Readonly<{ defaultUserIds?: string[] | null; onForbidden?: () => void }>) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button onClick={() => setOpen(true)}>mở</button>
      <BulkAssignShiftDialog
        open={open}
        onClose={() => setOpen(false)}
        branchId={BRANCH}
        roster={roster}
        weekDates={WEEK}
        defaultDates={WEEK}
        defaultUserIds={defaultUserIds}
        onForbidden={onForbidden}
      />
      <output data-testid="state">{open ? 'open' : 'closed'}</output>
    </>
  );
}

async function setup(
  props: Parameters<typeof Host>[0] = {},
  put: () => Response = () => json(okResult),
) {
  const calls = mockApi((call) => {
    if (call.method === 'GET' && call.path === `/branches/${BRANCH}/shift-templates`)
      return json({
        items: [morning, afternoon, middle, tpl(41, 'Ca cũ', '06:00', '07:00', 'archived')],
        suggestable: false,
      });
    if (call.method === 'PUT') return put();
    if (call.method === 'GET') return json({ items: [], truncated: false });
    return undefined;
  });
  renderScreen(<Host {...props} />);
  await screen.findByText('Ca sáng');
  return calls;
}
const saveButton = () => screen.getByRole('button', { name: 'Lưu ca' }) as HTMLButtonElement;
const state = () => screen.getByTestId('state').textContent;

describe('bulk assign shift dialog', () => {
  it('sends one bulk PUT without userIds when all staff are selected', async () => {
    const calls = await setup();
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(bulkPuts(calls)).toHaveLength(1));
    const [put] = bulkPuts(calls);
    expect(put?.path).toBe(`/branches/${BRANCH}/shifts/bulk`);
    expect(put?.body).toEqual({ dates: WEEK, templateIds: [morning.id] });
  });

  it('sends the chosen subset of staff and days', async () => {
    const calls = await setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Chọn nhân viên' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Bình Trần' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Chi Lê' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cả tuần' }));
    for (const date of WEEK) {
      const chip = screen.getByRole('button', { name: new RegExp(`${date.slice(8)}/11`) });
      if (!['2026-11-24', '2026-11-27'].includes(date)) fireEvent.click(chip);
    }
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca chiều/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(bulkPuts(calls)).toHaveLength(1));
    expect(bulkPuts(calls)[0]?.body).toEqual({
      userIds: [BINH, CHI],
      dates: ['2026-11-24', '2026-11-27'],
      templateIds: [afternoon.id],
    });
  });

  it('sends empty templateIds for day off', async () => {
    const calls = await setup();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Nghỉ (xóa ca)' }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(bulkPuts(calls)).toHaveLength(1));
    expect(bulkPuts(calls)[0]?.body).toMatchObject({ templateIds: [] });
  });

  it('starts in "some" mode with the default user ids', async () => {
    await setup({ defaultUserIds: [AN] });
    expect(
      (screen.getByRole('radio', { name: 'Chọn nhân viên' }) as HTMLInputElement).checked,
    ).toBe(true);
    expect((screen.getByRole('checkbox', { name: 'An Nguyễn' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect((screen.getByRole('checkbox', { name: 'Bình Trần' }) as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it('keeps save disabled without staff, day, template or with overlap', async () => {
    const calls = await setup({ defaultUserIds: [AN] });
    expect(saveButton().disabled).toBe(true);
    const ca = screen.getByRole('checkbox', { name: /Ca sáng/ });
    fireEvent.click(ca);
    expect(saveButton().disabled).toBe(false);
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca giữa ngày/ }));
    expect(saveButton().disabled).toBe(true);
    expect(screen.getByText(/bị trùng giờ/)).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca giữa ngày/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'An Nguyễn' }));
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: 'An Nguyễn' }));
    for (const chip of screen.getAllByRole('button', { pressed: true })) fireEvent.click(chip);
    expect(saveButton().disabled).toBe(true);
    fireEvent.click(saveButton());
    expect(bulkPuts(calls)).toHaveLength(0);
  });

  it('shows overlap dates and keeps the dialog and selections open on 409', async () => {
    await setup({}, () => problemBody(409, 'SHIFT_OVERLAP', { dates: ['2026-11-24'] }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(saveButton());
    expect(
      await screen.findByText(/24\/11/, { selector: '[role="alert"], [role="status"], div' }),
    ).toBeTruthy();
    expect(state()).toBe('open');
    expect((screen.getByRole('checkbox', { name: /Ca sáng/ }) as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it('shows a notice and refetches templates on archived template (422)', async () => {
    const calls = await setup({}, () => problemBody(422, 'SHIFT_TEMPLATE_ARCHIVED'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(saveButton());
    expect(await screen.findByText(/đã được lưu trữ/)).toBeTruthy();
    expect(state()).toBe('open');
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && c.path === `/branches/${BRANCH}/shift-templates`)
          .length,
      ).toBeGreaterThan(1),
    );
  });

  it('calls onForbidden and closes on 403', async () => {
    const onForbidden = vi.fn();
    await setup({ onForbidden }, () => problemBody(403, 'FORBIDDEN'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(onForbidden).toHaveBeenCalledTimes(1));
    expect(state()).toBe('closed');
  });

  it('closes on 404', async () => {
    await setup({}, () => problemBody(404, 'NOT_FOUND'));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('closed'));
  });

  it('closes and toasts created, removed and affected counts on success', async () => {
    await setup({}, () => json({ ...okResult, affectedAppointmentIds: [uid(99)] }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(state()).toBe('closed'));
    expect(await screen.findByText('Đã tạo 3 ca.')).toBeTruthy();
    expect(screen.getByText('Đã xóa 1 ca.')).toBeTruthy();
    expect(screen.getByText(/1 lịch hẹn có thể bị ảnh hưởng/)).toBeTruthy();
  });

  it('resets selections to defaults after cancel and reopen', async () => {
    await setup();
    fireEvent.click(screen.getByRole('radio', { name: 'Chọn nhân viên' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Ca sáng/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Hủy' }));
    expect(state()).toBe('closed');
    fireEvent.click(screen.getByRole('button', { name: 'mở' }));
    await waitFor(() => expect(state()).toBe('open'));
    expect(
      (screen.getByRole('radio', { name: /Tất cả nhân viên/ }) as HTMLInputElement).checked,
    ).toBe(true);
    expect((screen.getByRole('checkbox', { name: /Ca sáng/ }) as HTMLInputElement).checked).toBe(
      false,
    );
  });

  it('exposes day chips with aria-pressed', async () => {
    await setup();
    const chip = screen.getByRole('button', { name: 'T2 23/11' });
    expect(chip.getAttribute('aria-pressed')).toBe('true');
    fireEvent.click(chip);
    expect(chip.getAttribute('aria-pressed')).toBe('false');
  });
});
