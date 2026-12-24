// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { AppointmentSheet } from '../components/appointments/appointment-sheet';
import { AppointmentDecisionDialog } from '../components/appointments/decision-dialogs';
import type { AppointmentDetail } from '../lib/appointments/detail';
import {
  json,
  mockApi as mockAnyApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const navigation = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ notFound: navigation.notFound }));

// The sheet reads /me for the inventory section (S8-17b2). These users hold no inventory grant, so
// /me is answered on its own path and any inventory request fails the test.
function mockApi(route: (call: Call) => Response | Promise<Response> | undefined) {
  return mockAnyApi((call) => {
    if (call.path === '/me') return json(ownerMe);
    if (call.path.startsWith('/inventory/')) throw new Error(`unexpected ${call.path}`);
    return route(call);
  });
}

const appointment: AppointmentDetail = {
  id: uid(10),
  branchId: uid(2),
  serviceId: uid(3),
  serviceName: 'Peel da',
  status: 'pending',
  version: 2,
  startsAt: '2026-11-15T07:30:00Z',
  endsAt: '2026-11-15T08:15:00Z',
  blockedUntil: '2026-11-15T08:30:00Z',
  customer: { id: null, name: null },
  contactName: null,
  contactPhoneE164: '09xx xxx 123',
  source: 'staff',
  customerNotNotified: false,
  customerNote: null,
  internalNote: null,
  performerName: null,
  performerUserId: null,
  resourceId: null,
  allowedActions: ['confirm', 'propose', 'reject', 'edit'],
  history: [],
  reminders: [],
};
const people = [
  { userId: uid(4), name: 'Lan', free: true, overlappable: false },
  { userId: uid(5), name: 'Hà', free: false, overlappable: false },
];
const slot = {
  startsAt: appointment.startsAt,
  endsAt: appointment.endsAt,
  free: true,
  performers: people,
};
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('appointment detail', () => {
  it.each([
    {
      actions: ['confirm', 'propose', 'reject', 'edit'],
      labels: ['Từ chối', 'Đề xuất giờ', 'Duyệt'],
    },
    { actions: ['check-in', 'cancel', 'no-show'], labels: ['Check-in', 'Vắng mặt', 'Hủy'] },
    {
      actions: ['check-in', 'cancel', 'no-show', 'delete'],
      labels: ['Check-in', 'Vắng mặt', 'Hủy', 'Xóa lịch hẹn'],
    },
    { actions: ['start'], labels: ['Đang làm'] },
    { actions: [], labels: [] },
  ] as const)('renders only server actions $actions', async ({ actions, labels }) => {
    mockApi(() => json({ ...appointment, allowedActions: actions }));
    renderScreen(<AppointmentSheet id={appointment.id} onClose={vi.fn()} />);
    const dialog = await screen.findByRole('dialog', { name: 'Peel da' });
    expect(
      Array.from(dialog.querySelectorAll('footer button')).map((el) => el.textContent),
    ).toEqual(labels);
    expect(dialog.querySelector('a[href^="/khach-hang/"]')).toBeNull();
    expect(within(dialog).getByText(/09xx xxx 123/)).toBeTruthy();
    expect(within(dialog).queryByText('Lịch sử')).toBeNull();
    expect(within(dialog).queryByRole('button', { name: 'Ghi vật tư đã dùng' })).toBeNull();
  });

  it.each([
    ['walk_in', 1],
    ['staff', 0],
  ] as const)('labels the source %s with %i walk-in badge', async (source, count) => {
    mockApi(() => json({ ...appointment, source }));
    renderScreen(<AppointmentSheet id={appointment.id} onClose={vi.fn()} />);
    await screen.findByRole('dialog', { name: 'Peel da' });
    expect(screen.queryAllByText('Tại quầy')).toHaveLength(count);
  });

  it('shows a placeholder for a customer with no name at all', async () => {
    mockApi(() => json({ ...appointment, customer: { id: uid(8), name: '' } }));
    renderScreen(<AppointmentSheet id={appointment.id} onClose={vi.fn()} />);
    expect(
      (await screen.findByRole('link', { name: 'Khách chưa có tên' })).getAttribute('href'),
    ).toBe(`/khach-hang/${uid(8)}`);
  });

  it('shows edit only with its callback and renders customer link, notes and history safely', async () => {
    mockApi(() =>
      json({
        ...appointment,
        customer: { id: uid(8), name: 'Ngọc' },
        customerNote: 'Ghi chú khách',
        internalNote: 'Ghi chú riêng',
        history: [
          {
            actorKind: 'customer',
            actorUserId: null,
            createdAt: appointment.startsAt,
            fromStatus: null,
            toStatus: 'pending',
            reasonCode: null,
          },
        ],
      }),
    );
    const edit = vi.fn();
    renderScreen(<AppointmentSheet id={appointment.id} onClose={vi.fn()} onEdit={edit} />);
    expect((await screen.findByRole('link', { name: 'Ngọc' })).getAttribute('href')).toBe(
      `/khach-hang/${uid(8)}`,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Sửa lịch' }));
    expect(edit).toHaveBeenCalledOnce();
    expect(screen.getByText('Ghi chú riêng')).toBeTruthy();
    expect(screen.getByRole('list').textContent).toContain('Khách');
    expect(screen.getByRole('list').textContent).not.toContain('null');
  });

  it.each(['VERSION_CONFLICT', 'INVALID_TRANSITION'])(
    'reloads detail after %s on a status button',
    async (code) => {
      const calls = mockApi((call) =>
        call.method === 'POST'
          ? problem(409, code)
          : json({ ...appointment, allowedActions: ['start'] }),
      );
      renderScreen(<AppointmentSheet id={appointment.id} onClose={vi.fn()} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Đang làm' }));
      await screen.findByText(
        code === 'VERSION_CONFLICT'
          ? 'Lịch vừa được người khác cập nhật'
          : 'Lịch vừa thay đổi trạng thái. Đang tải lại…',
      );
      await waitFor(() =>
        expect(
          calls.filter(
            (call) => call.method === 'GET' && call.path === `/appointments/${appointment.id}`,
          ),
        ).toHaveLength(2),
      );
    },
  );

  it('uses the Next notFound boundary for a missing id', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { Component } = await import('react');
    class Boundary extends Component<{ children: import('react').ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      override render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    mockApi(() => problem(404, 'NOT_FOUND'));
    renderScreen(
      <Boundary>
        <AppointmentSheet id={appointment.id} onClose={vi.fn()} />
      </Boundary>,
    );
    await waitFor(() => expect(navigation.notFound).toHaveBeenCalled());
    consoleError.mockRestore();
  });

  it('shows a permission toast on a forbidden action', async () => {
    const close = vi.fn();
    mockApi((call) =>
      call.method === 'POST'
        ? problem(403, 'FORBIDDEN')
        : json({ ...appointment, allowedActions: ['check-in'] }),
    );
    renderScreen(<AppointmentSheet id={appointment.id} onClose={close} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Check-in' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(screen.getByRole('region', { name: 'Thông báo' }).textContent).toContain(
      'Bạn không có quyền thực hiện thao tác này',
    );
  });
});

describe('appointment decisions', () => {
  it.each(['VERSION_CONFLICT', 'INVALID_TRANSITION'])(
    'reloads the open detail after %s during a decision',
    async (code) => {
      const calls = mockApi((call) => {
        if (call.method === 'POST') return problem(409, code);
        if (call.path.endsWith('/availability')) return json({ slots: [slot] });
        if (call.path.endsWith('/resources')) return json({ items: [] });
        return json(appointment);
      });
      renderScreen(<AppointmentSheet id={appointment.id} onClose={vi.fn()} />);
      fireEvent.click(await screen.findByRole('button', { name: 'Duyệt' }));
      fireEvent.click(await screen.findByRole('radio', { name: 'Lan' }));
      fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
      await waitFor(() =>
        expect(
          calls.filter((call) => call.path === `/appointments/${appointment.id}`),
        ).toHaveLength(2),
      );
      expect((screen.getByRole('radio', { name: 'Lan' }) as HTMLInputElement).checked).toBe(true);
    },
  );
  it('disables busy performers and requires a selected free performer', async () => {
    mockApi((call) => json(call.path.endsWith('/resources') ? { items: [] } : { slots: [slot] }));
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={vi.fn()} />,
    );
    expect((await screen.findByRole('radio', { name: 'Hà Bận' })).hasAttribute('disabled')).toBe(
      true,
    );
    expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Lan' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
  });

  it('confirms with a busy performer after an overlap reason when the policy allows it', async () => {
    const calls = mockApi((call) =>
      call.method === 'POST'
        ? json({ ...appointment, status: 'confirmed', version: 3 })
        : json(
            call.path.endsWith('/resources')
              ? { items: [] }
              : {
                  slots: [
                    {
                      ...slot,
                      free: false,
                      performers: [people[0]!, { ...people[1]!, overlappable: true }],
                    },
                  ],
                  overlapOverrideAllowed: true,
                },
          ),
    );
    const onClose = vi.fn();
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={onClose} />,
    );
    const busy = await screen.findByRole('radio', { name: 'Hà Bận, có thể đặt trùng' });
    expect(busy.hasAttribute('disabled')).toBe(false);
    fireEvent.click(busy);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
    expect(calls.some((call) => call.method === 'POST')).toBe(false);
    await screen.findByText('Đặt trùng lịch?');
    expect(screen.getByRole('button', { name: 'Vẫn đặt' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByRole('combobox', { name: 'Lý do đặt trùng' }), {
      target: { value: 'customer_request' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Vẫn đặt' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      performerUserId: uid(5),
      overrideOverlap: true,
      overrideReasonCode: 'customer_request',
    });
  });

  it('keeps a performer who cannot be overridden locked even when the policy allows overlap', async () => {
    mockApi((call) =>
      json(
        call.path.endsWith('/resources')
          ? { items: [] }
          : { slots: [{ ...slot, free: false }], overlapOverrideAllowed: true },
      ),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={vi.fn()} />,
    );
    // Hà is not free and not overlappable (off shift, or held): the API never lets this through.
    expect((await screen.findByRole('radio', { name: 'Hà Bận' })).hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('explains an off-shift rejection instead of a generic error', async () => {
    mockApi((call) =>
      call.method === 'POST'
        ? problem(409, 'PERFORMER_OFF_SHIFT')
        : json(call.path.endsWith('/resources') ? { items: [] } : { slots: [slot] }),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: 'Lan' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
    await screen.findByText('Người làm không có ca vào giờ này, chọn người hoặc giờ khác');
  });

  it('preselects the booked performer when confirming', async () => {
    const booked = uid(4);
    const calls = mockApi((call) =>
      call.method === 'POST'
        ? json({ ...appointment, status: 'confirmed', version: 3 })
        : json(call.path.endsWith('/resources') ? { items: [] } : { slots: [slot] }),
    );
    const close = vi.fn();
    renderScreen(
      <AppointmentDecisionDialog
        mode="confirm"
        appointment={{
          ...appointment,
          performerUserId: booked,
          performerName: 'Lan',
        }}
        onClose={close}
      />,
    );
    const radio = (await screen.findByRole('radio', { name: 'Lan' })) as HTMLInputElement;
    expect(radio.checked).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      performerUserId: booked,
    });
  });

  it('explains when the booked performer is no longer available and lets staff choose another', async () => {
    mockApi((call) => json(call.path.endsWith('/resources') ? { items: [] } : { slots: [slot] }));
    renderScreen(
      <AppointmentDecisionDialog
        mode="confirm"
        appointment={{
          ...appointment,
          performerUserId: uid(9),
          performerName: 'Người đã nghỉ',
        }}
        onClose={vi.fn()}
      />,
    );
    expect(
      await screen.findByText('Người làm đã đặt không còn khả dụng. Hãy chọn người khác.'),
    ).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
      true,
    );
    fireEvent.click(screen.getByRole('radio', { name: 'Lan' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
  });

  it('does not preselect a performer when proposing another time', async () => {
    mockApi((call) =>
      json(
        call.path.endsWith('/resources')
          ? { items: [] }
          : { slots: [slot, { ...slot, startsAt: '2026-11-15T09:00:00Z' }] },
      ),
    );
    renderScreen(
      <AppointmentDecisionDialog
        mode="propose"
        appointment={{ ...appointment, performerUserId: uid(4), performerName: 'Lan' }}
        onClose={vi.fn()}
      />,
    );
    await screen.findByRole('option', { name: 'Lan' });
    expect((screen.getByRole('combobox', { name: 'Người làm' }) as HTMLSelectElement).value).toBe(
      '',
    );
  });

  it('does not ask for an overlap reason when the chosen performer is free', async () => {
    const calls = mockApi((call) =>
      call.method === 'POST'
        ? json({ ...appointment, status: 'confirmed', version: 3 })
        : json(
            call.path.endsWith('/resources')
              ? { items: [] }
              : { slots: [slot], overlapOverrideAllowed: true },
          ),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: 'Lan' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
    await waitFor(() => expect(calls.some((call) => call.method === 'POST')).toBe(true));
    expect(screen.queryByText('Đặt trùng lịch?')).toBeNull();
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      performerUserId: uid(4),
    });
  });

  it('never substitutes another slot when the appointment slot is missing', async () => {
    mockApi((call) =>
      json(
        call.path.endsWith('/resources')
          ? { items: [{ id: uid(6), name: 'Phòng 2' }] }
          : { slots: [{ ...slot, startsAt: '2026-11-15T02:00:00Z' }] },
      ),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={vi.fn()} />,
    );
    await screen.findByRole('option', { name: 'Phòng 2' });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        true,
      ),
    );
    expect(screen.queryByRole('radio', { name: 'Lan' })).toBeNull();
  });

  it('keeps form values and refetches availability after SLOT_TAKEN', async () => {
    const calls = mockApi((call) =>
      call.method === 'POST'
        ? problem(409, 'SLOT_TAKEN')
        : json(
            call.path.endsWith('/resources')
              ? { items: [{ id: uid(6), name: 'Phòng 2' }] }
              : { slots: [slot] },
          ),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="confirm" appointment={appointment} onClose={vi.fn()} />,
    );
    fireEvent.click(await screen.findByRole('radio', { name: 'Lan' }));
    fireEvent.change(await screen.findByRole('combobox', { name: 'Phòng/giường' }), {
      target: { value: uid(6) },
    });
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    const before = calls.filter((call) => call.path.endsWith('/availability')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
    await screen.findByText('Giờ này vừa có người đặt, chọn giờ khác');
    await waitFor(() =>
      expect(calls.filter((call) => call.path.endsWith('/availability')).length).toBeGreaterThan(
        before,
      ),
    );
    expect((screen.getByRole('radio', { name: 'Lan' }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe(uid(6));
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      performerUserId: uid(4),
      resourceId: uid(6),
    });
    const query = new URLSearchParams(
      calls.find((call) => call.path.endsWith('/availability'))?.search,
    );
    expect(query.get('excludeAppointmentId')).toBe(appointment.id);
    expect(query.get('date')).toBe('2026-11-15');
  });

  it('requires clicking a free proposal time, clears it on date changes, and sends only schema fields', async () => {
    const close = vi.fn();
    const calls = mockApi((call) =>
      json(
        call.method === 'POST'
          ? {}
          : { slots: [slot, { ...slot, free: false, startsAt: '2026-11-15T09:00:00Z' }] },
      ),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={close} />,
    );
    await screen.findByRole('option', { name: 'Lan' });
    fireEvent.change(await screen.findByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(4) },
    });
    await screen.findByRole('button', { name: '14:30' });
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(true);
    expect(screen.queryByRole('button', { name: '16:00' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '14:30' }));
    fireEvent.change(screen.getByLabelText('Ngày đề xuất'), { target: { value: '2026-11-16' } });
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(screen.getByLabelText('Ngày đề xuất'), { target: { value: '2026-11-15' } });
    fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
    fireEvent.click(screen.getByRole('button', { name: 'Gửi đề xuất' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      startsAt: slot.startsAt,
    });
  });

  it.each(['reject', 'cancel'] as const)(
    '%s sends a coded reason and internal note without loading availability',
    async (mode) => {
      const calls = mockApi(() => json({}));
      const close = vi.fn();
      renderScreen(
        <AppointmentDecisionDialog mode={mode} appointment={appointment} onClose={close} />,
      );
      fireEvent.click(screen.getByRole('radio', { name: 'Khác' }));
      const note = screen.getByRole('textbox', { name: 'Ghi chú nội bộ (tối đa 300 ký tự)' });
      expect(note.getAttribute('maxlength')).toBe('300');
      fireEvent.change(note, { target: { value: 'Ghi chú riêng' } });
      fireEvent.click(
        screen.getByRole('button', { name: mode === 'reject' ? 'Từ chối' : 'Xác nhận hủy' }),
      );
      await waitFor(() => expect(close).toHaveBeenCalledOnce());
      expect(calls).toHaveLength(1);
      expect(calls[0]?.body).toEqual({ version: 2, reasonCode: 'other', note: 'Ghi chú riêng' });
    },
  );

  it('offers silent delete and cancels without notifying the customer', async () => {
    const calls = mockApi(() => json({}));
    const close = vi.fn();
    renderScreen(
      <AppointmentDecisionDialog mode="delete" appointment={appointment} onClose={close} />,
    );
    expect(screen.getByText(/không gửi thông báo cho khách/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa lịch hẹn' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(calls).toHaveLength(1);
    expect(calls[0]?.body).toEqual({
      version: 2,
      reasonCode: 'other',
      notifyCustomer: false,
    });
  });
});

describe('appointment propose exact time', () => {
  const exactAvailability = {
    slots: [slot, { ...slot, free: false, startsAt: '2026-11-15T09:00:00Z' }],
    exactStartAllowed: true,
    startMode: 'exact',
    slotStepMinutes: 15,
  };

  it('sends an off-grid proposed time and stays disabled before a performer is chosen', async () => {
    const close = vi.fn();
    const calls = mockApi((call) => json(call.method === 'POST' ? {} : exactAvailability));
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={close} />,
    );
    const input = await screen.findByLabelText('Giờ cụ thể');
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(input, { target: { value: '09:17' } });
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(true);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
    fireEvent.change(screen.getByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(4) },
    });
    expect(input).toHaveProperty('value', '');
    fireEvent.change(input, { target: { value: '09:17' } });
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(
      false,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Gửi đề xuất' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      startsAt: '2026-11-15T02:17:00.000Z',
    });
  });

  it('shows START_NOT_ON_STEP, clears the field and refetches availability', async () => {
    const calls = mockApi((call) =>
      call.method === 'POST' ? problem(422, 'START_NOT_ON_STEP') : json(exactAvailability),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={vi.fn()} />,
    );
    const input = await screen.findByLabelText('Giờ cụ thể');
    fireEvent.change(screen.getByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(4) },
    });
    fireEvent.change(input, { target: { value: '09:17' } });
    const before = calls.filter((call) => call.path.endsWith('/availability')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Gửi đề xuất' }));
    await screen.findByText('Giờ này không khớp bước đặt lịch của cơ sở. Chọn giờ khác.');
    expect(input).toHaveProperty('value', '');
    await waitFor(() =>
      expect(calls.filter((call) => call.path.endsWith('/availability')).length).toBeGreaterThan(
        before,
      ),
    );
  });

  it('hides the exact time field when the flag is missing', async () => {
    mockApi(() => json({ slots: [slot] }));
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={vi.fn()} />,
    );
    await screen.findByRole('option', { name: 'Lan' });
    expect(screen.queryByLabelText('Giờ cụ thể')).toBeNull();
  });

  it('shows a busy message when an exact time matches a busy slot', async () => {
    mockApi((call) => json(call.method === 'POST' ? {} : exactAvailability));
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={vi.fn()} />,
    );
    const input = await screen.findByLabelText('Giờ cụ thể');
    fireEvent.change(screen.getByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(4) },
    });
    fireEvent.change(input, { target: { value: '16:00' } });
    const message = await screen.findByText('Giờ này đã kín, chọn giờ khác.');
    expect(message.getAttribute('role')).toBe('status');
    expect(input.getAttribute('aria-invalid')).toBe('true');
    expect((input.getAttribute('aria-describedby') ?? '').split(' ')).toContain(message.id);
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(true);
    fireEvent.change(input, { target: { value: '09:17' } });
    expect(screen.queryByText('Giờ này đã kín, chọn giờ khác.')).toBeNull();
  });

  it('shows SLOT_TAKEN, clears the exact field and refetches availability', async () => {
    const calls = mockApi((call) =>
      call.method === 'POST' ? problem(409, 'SLOT_TAKEN') : json(exactAvailability),
    );
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={vi.fn()} />,
    );
    const input = await screen.findByLabelText('Giờ cụ thể');
    fireEvent.change(screen.getByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(4) },
    });
    fireEvent.change(input, { target: { value: '09:17' } });
    const before = calls.filter((call) => call.path.endsWith('/availability')).length;
    fireEvent.click(screen.getByRole('button', { name: 'Gửi đề xuất' }));
    await screen.findByText('Giờ này vừa có người đặt, chọn giờ khác');
    expect(input).toHaveProperty('value', '');
    expect(screen.getByRole('button', { name: 'Gửi đề xuất' }).hasAttribute('disabled')).toBe(true);
    await waitFor(() =>
      expect(calls.filter((call) => call.path.endsWith('/availability')).length).toBeGreaterThan(
        before,
      ),
    );
  });

  it('clears the exact field when the propose date or performer changes', async () => {
    mockApi((call) => json(call.method === 'POST' ? {} : exactAvailability));
    renderScreen(
      <AppointmentDecisionDialog mode="propose" appointment={appointment} onClose={vi.fn()} />,
    );
    const input = await screen.findByLabelText('Giờ cụ thể');
    fireEvent.change(input, { target: { value: '09:17' } });
    expect(input).toHaveProperty('value', '09:17');
    fireEvent.change(screen.getByLabelText('Ngày đề xuất'), {
      target: { value: '2026-11-16' },
    });
    const afterDate = await screen.findByLabelText('Giờ cụ thể');
    expect(afterDate).toHaveProperty('value', '');
    fireEvent.change(screen.getByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(4) },
    });
    fireEvent.change(afterDate, { target: { value: '09:17' } });
    expect(afterDate).toHaveProperty('value', '09:17');
    fireEvent.change(screen.getByRole('combobox', { name: 'Người làm' }), {
      target: { value: uid(5) },
    });
    expect(afterDate).toHaveProperty('value', '');
  });
});

describe('appointment confirm exact time', () => {
  it('confirms an off-grid exact appointment using the staff performer list', async () => {
    const close = vi.fn();
    const calls = mockApi((call) => {
      if (call.method === 'POST') return json({});
      if (call.path.endsWith('/resources')) return json({ items: [] });
      return json({
        exactStartAllowed: true,
        startMode: 'exact',
        slotStepMinutes: 15,
        performers: [{ userId: uid(4), name: 'Lan' }],
        slots: [slot],
      });
    });
    renderScreen(
      <AppointmentDecisionDialog
        mode="confirm"
        appointment={{
          ...appointment,
          startsAt: '2026-11-15T02:17:00.000Z',
          endsAt: '2026-11-15T02:47:00.000Z',
        }}
        onClose={close}
      />,
    );
    const radio = await screen.findByRole('radio', { name: 'Lan' });
    expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
      true,
    );
    expect(
      screen.queryByText('Không có khung giờ phù hợp. Hãy chọn ngày hoặc giờ khác.'),
    ).toBeNull();
    fireEvent.click(radio);
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Xác nhận duyệt' }).hasAttribute('disabled')).toBe(
        false,
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận duyệt' }));
    await waitFor(() => expect(close).toHaveBeenCalledOnce());
    expect(calls.find((call) => call.method === 'POST')?.body).toEqual({
      version: 2,
      performerUserId: uid(4),
    });
  });
});
