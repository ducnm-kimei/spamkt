// @vitest-environment jsdom
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { AppointmentForm } from '../components/appointments/appointment-form';
import type { AppointmentDetail } from '../lib/appointments/detail';
import type { Me } from '../lib/auth/use-me';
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

const date = '2026-11-15';
const startsAt = `${date}T14:30:00+07:00`;
const branchId = uid(2);
const serviceId = uid(6);
const customerId = uid(7);
const performerId = uid(8);
const all = { all: true, branchIds: [], assigned: false, own: false };
const me: Me = {
  ...ownerMe,
  memberships: [],
  permissions: { 'appointment.create': all, 'customer.view': all, 'appointment.approve': all },
};
const sale: Me = {
  ...me,
  isOwner: false,
  permissions: {
    'appointment.create': { ...all, all: false, assigned: true },
    'customer.view': all,
  },
};
const customer = {
  id: customerId,
  name: 'Ngọc',
  phone: '09xx xxx 123',
  saleAssignees: [{ userId: me.user.id }],
};
const slot = {
  startsAt,
  endsAt: `${date}T15:30:00+07:00`,
  free: true,
  performers: [{ userId: performerId, name: 'Lan', free: true }],
};
const detail: AppointmentDetail = {
  id: uid(9),
  branchId,
  serviceId,
  serviceName: 'Peel da',
  customer: { id: customerId, name: 'Ngọc' },
  startsAt,
  endsAt: slot.endsAt,
  blockedUntil: slot.endsAt,
  version: 2,
  status: 'pending',
  allowedActions: ['edit'],
  history: [],
  reminders: [],
  performerUserId: null,
  performerName: null,
  resourceId: null,
  internalNote: 'Cũ',
  customerNote: null,
  contactName: null,
  contactPhoneE164: null,
  source: 'staff',
  customerNotNotified: false,
};
function read(call: Call) {
  if (call.path === '/customers') return json({ items: [customer], nextCursor: null });
  if (call.path.endsWith('/services'))
    return json({
      items: [{ enabled: true, service: { id: serviceId, name: 'Peel da', resourceKind: null } }],
    });
  if (call.path.endsWith('/availability'))
    return json({ slots: [slot, { ...slot, startsAt: `${date}T16:00:00+07:00`, free: false }] });
  throw new Error(`Unexpected request: ${call.method} ${call.path}`);
}
const show = (actor = me, close = vi.fn()) =>
  renderScreen(<AppointmentForm me={actor} date={date} onClose={close} />);
const change = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
async function fill() {
  change('Cơ sở', branchId);
  await screen.findByRole('option', { name: 'Peel da' });
  change('Dịch vụ', serviceId);
  change('Tìm khách', 'Ngọc');
  fireEvent.click(await screen.findByRole('button', { name: /Ngọc.*09xx xxx 123/ }));
  fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
}

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('prefills a minimal customer and branch without a search field', async () => {
  const calls = mockApi(read);
  renderScreen(
    <AppointmentForm
      me={me}
      date={date}
      initialCustomer={{ id: customerId, name: 'Ngọc' }}
      initialBranchId={branchId}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByText('Ngọc')).toBeTruthy();
  expect(screen.queryByRole('searchbox', { name: 'Tìm khách' })).toBeNull();
  expect(screen.getByLabelText('Cơ sở')).toHaveProperty('value', branchId);
  await screen.findByRole('option', { name: 'Peel da' });
  expect(calls.some(({ path }) => path === '/customers')).toBe(false);
});

it('keeps customer search when no initial customer is supplied', () => {
  mockApi(read);
  show();
  expect(screen.getByRole('searchbox', { name: 'Tìm khách' })).toBeTruthy();
});

it.each([
  ['owner', all, branchId, true],
  ['manager', { ...all, all: false, branchIds: [branchId] }, branchId, true],
  ['manager outside approval', { ...all, all: false, branchIds: [branchId] }, uid(3), false],
] as const)('shows confirm according to branch scope for %s', (_role, scope, branch, visible) => {
  mockApi(read);
  show({
    ...me,
    permissions: {
      ...me.permissions,
      'appointment.approve': { ...scope, branchIds: [...scope.branchIds] },
    },
  });
  change('Cơ sở', branch);
  expect(Boolean(screen.queryByRole('checkbox', { name: 'Xác nhận luôn' }))).toBe(visible);
});

it('sends a pending appointment for Sale and marks taken slots unavailable', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => (call.method === 'POST' ? json({}) : read(call)));
  show(sale, close);
  await fill();
  expect(screen.queryByRole('checkbox', { name: 'Xác nhận luôn' })).toBeNull();
  expect(screen.getByRole('button', { name: '16:00, đã kín' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls.find(({ method }) => method === 'POST')?.body).toEqual({
    branchId,
    serviceId,
    customerId,
    startsAt,
    status: 'pending',
  });
  expect(
    new URLSearchParams(calls.find(({ path }) => path === '/customers')?.search).get(
      'assigneeUserId',
    ),
  ).toBe(me.user.id);
});

it('requires a performer to confirm now and sends the selected performer', async () => {
  const calls = mockApi((call) => (call.method === 'POST' ? json({}) : read(call)));
  show();
  await fill();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Xác nhận luôn' }));
  expect(screen.getByRole('button', { name: 'Lưu lịch hẹn' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Chưa chọn người làm.')).toBeTruthy();
  change('Người làm', performerId);
  fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  await waitFor(() =>
    expect(calls.find(({ method }) => method === 'POST')?.body).toMatchObject({
      status: 'confirmed',
      performerUserId: performerId,
    }),
  );
});

it('requires an eligible resource for immediate confirmation when the service needs one', async () => {
  const roomId = uid(15);
  const calls = mockApi((call) => {
    if (call.method === 'POST') return json({});
    if (call.path.endsWith('/services'))
      return json({
        items: [
          { enabled: true, service: { id: serviceId, name: 'Peel da', resourceKind: 'room' } },
        ],
      });
    if (call.path.endsWith('/resources'))
      return json({
        items: [
          { id: roomId, name: 'Phòng 1', kind: 'room', status: 'active' },
          { id: uid(16), name: 'Giường 1', kind: 'bed', status: 'active' },
        ],
      });
    return read(call);
  });
  show({ ...me, permissions: { ...me.permissions, 'booking.settings': all } });
  await fill();
  fireEvent.click(screen.getByRole('checkbox', { name: 'Xác nhận luôn' }));
  change('Người làm', performerId);
  fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
  await screen.findByRole('option', { name: 'Phòng 1' });
  expect(screen.queryByRole('option', { name: 'Giường 1' })).toBeNull();
  const save = screen.getByRole('button', { name: 'Lưu lịch hẹn' });
  expect(save.hasAttribute('disabled')).toBe(true);
  change('Phòng/giường', roomId);
  fireEvent.click(save);
  await waitFor(() =>
    expect(calls.find(({ method }) => method === 'POST')?.body).toMatchObject({
      resourceId: roomId,
      status: 'confirmed',
    }),
  );
});

it('keeps the draft and the idempotency key after SLOT_TAKEN and reloads only availability', async () => {
  let attempts = 0;
  const calls = mockApi((call) =>
    call.method === 'POST'
      ? ++attempts === 1
        ? problem(409, 'SLOT_TAKEN')
        : json({})
      : read(call),
  );
  const fetchMock = vi.mocked(fetch);
  show(sale);
  await fill();
  change('Ghi chú nội bộ', 'Giữ ghi chú');
  const before = calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await screen.findByText('Giờ này vừa có người đặt, chọn giờ khác');
  await waitFor(() =>
    expect(calls.slice(before).map(({ path }) => path)).toEqual([
      '/appointments',
      '/appointments/availability',
    ]),
  );
  expect(screen.getByText('Ngọc')).toBeTruthy();
  expect(screen.getByLabelText('Dịch vụ')).toHaveProperty('value', serviceId);
  expect(screen.getByLabelText('Ghi chú nội bộ')).toHaveProperty('value', 'Giữ ghi chú');
  expect(screen.getByRole('button', { name: 'Gửi chờ duyệt' }).hasAttribute('disabled')).toBe(true);
  fireEvent.click(await screen.findByRole('button', { name: '14:30' }));
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await waitFor(() => expect(attempts).toBe(2));
  const keys = fetchMock.mock.calls
    .map(([request]) => request as Request)
    .filter(({ method }) => method === 'POST')
    .map(({ headers }) => headers.get('Idempotency-Key'));
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});

it('reloads the version after a conflict and waits for consent to reapply the note', async () => {
  let writes = 0;
  const calls = mockApi((call) => {
    if (call.method === 'PATCH')
      return ++writes === 1 ? problem(409, 'VERSION_CONFLICT') : json({});
    return json({ ...detail, version: 3, internalNote: 'Từ server' });
  });
  renderScreen(<AppointmentForm me={me} date={date} appointment={detail} onClose={vi.fn()} />);
  expect(screen.getByLabelText('Khách hàng')).toHaveProperty('readOnly', true);
  expect(screen.getByLabelText('Cơ sở')).toHaveProperty('readOnly', true);
  change('Ghi chú nội bộ', 'Giữ thay đổi');
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Áp lại thay đổi?' }));
  expect(writes).toBe(1);
  expect(screen.getByLabelText('Ghi chú nội bộ')).toHaveProperty('value', 'Giữ thay đổi');
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  await waitFor(() =>
    expect(calls.filter(({ method }) => method === 'PATCH').map(({ body }) => body)).toEqual([
      { version: 2, internalNote: 'Giữ thay đổi' },
      { version: 3, internalNote: 'Giữ thay đổi' },
    ]),
  );
});

it('disables customer search without customer.view', () => {
  const calls = mockApi(read);
  show({ ...sale, permissions: { 'appointment.create': all } });
  change('Cơ sở', branchId);
  expect(screen.getByRole('searchbox', { name: 'Tìm khách' }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Bạn chưa có quyền tìm khách')).toBeTruthy();
  expect(calls.some(({ path }) => path === '/customers')).toBe(false);
});

it('reschedules a confirmed appointment with the raw slot time and excludes itself from availability', async () => {
  const later = `${date}T15:00:00+07:00`;
  const close = vi.fn();
  const calls = mockApi((call) => {
    if (call.method === 'PATCH') return json({});
    if (call.path.endsWith('/availability'))
      return json({ slots: [slot, { ...slot, startsAt: later }] });
    return read(call);
  });
  renderScreen(
    <AppointmentForm
      me={me}
      date={date}
      appointment={{ ...detail, status: 'confirmed', performerUserId: performerId }}
      onClose={close}
    />,
  );
  fireEvent.click(await screen.findByRole('button', { name: '15:00' }));
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toEqual({
    version: 2,
    startsAt: later,
  });
  expect(
    calls
      .filter(({ path }) => path.endsWith('/availability'))
      .map(({ search }) => Object.fromEntries(new URLSearchParams(search))),
  ).toEqual(
    expect.arrayContaining([
      { branchId, serviceId, date, excludeAppointmentId: detail.id, performerUserId: performerId },
    ]),
  );
});

it('closes and shows a permission toast when a save is forbidden', async () => {
  const close = vi.fn();
  mockApi((call) => (call.method === 'POST' ? problem(403, 'PERMISSION_DENIED') : read(call)));
  show(sale, close);
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  expect(
    await within(screen.getByRole('region', { name: 'Thông báo' })).findByText(
      'Bạn không có quyền thực hiện thao tác này',
    ),
  ).toBeTruthy();
  expect(close).toHaveBeenCalledOnce();
});

it('shows empty search and appends cursor pages with server-masked phones', async () => {
  const calls = mockApi((call) => {
    if (call.path !== '/customers') return read(call);
    const params = new URLSearchParams(call.search);
    if (params.get('q') === 'Trống') return json({ items: [], nextCursor: null });
    if (params.get('cursor') === 'page-2')
      return json({
        items: [{ ...customer, id: uid(14), name: 'Ngọc Mai', phone: '08xx xxx 888' }],
        nextCursor: null,
      });
    return json({ items: [customer], nextCursor: 'page-2' });
  });
  show();
  change('Cơ sở', branchId);
  change('Tìm khách', 'Trống');
  await screen.findByText('Không có khách');
  change('Tìm khách', 'Ngọc');
  await screen.findByRole('button', { name: 'Ngọc 09xx xxx 123' });
  fireEvent.click(screen.getByRole('button', { name: 'Xem thêm khách' }));
  await screen.findByRole('button', { name: 'Ngọc Mai 08xx xxx 888' });
  expect(screen.getByRole('button', { name: 'Ngọc 09xx xxx 123' })).toBeTruthy();
  expect(
    calls
      .filter(({ path }) => path === '/customers')
      .map(({ search }) => new URLSearchParams(search).get('cursor')),
  ).toEqual([null, null, 'page-2']);
});

const lan = { userId: performerId, name: 'Lan' };
async function showAvailability(respond: (call: Call) => object) {
  mockApi((call) => (call.path.endsWith('/availability') ? json(respond(call)) : read(call)));
  show();
  change('Cơ sở', branchId);
  await screen.findByRole('option', { name: 'Peel da' });
  change('Dịch vụ', serviceId);
}

it.each([
  ['date_out_of_range', 'Ngày hoặc giờ này đã qua hoặc vượt quá số ngày được đặt trước của cơ sở.'],
  ['no_opening_hours', 'Cơ sở chưa thiết lập giờ mở cửa.'],
  ['branch_closed', 'Cơ sở nghỉ ngày này. Hãy chọn ngày khác.'],
  ['service_exceeds_hours', 'Giờ mở cửa ngày này không đủ cho thời lượng dịch vụ và dọn phòng.'],
  ['no_resource', 'Cơ sở chưa có phòng, giường hoặc máy đúng loại mà dịch vụ này cần.'],
  ['no_doctor', 'Chưa có bác sỹ đủ điều kiện làm dịch vụ này tại cơ sở.'],
  ['no_performer', 'Chưa có người làm được gán kỹ năng cho dịch vụ này tại cơ sở.'],
  ['no_shift', 'Chưa xếp ca phù hợp cho người làm trong ngày này (cơ sở đang đặt lịch theo ca).'],
  ['fully_booked', 'Đã kín lịch trong ngày này. Hãy chọn ngày khác.'],
])('explains why there is no slot for %s', async (reason, message) => {
  await showAvailability(() => ({ slots: [], reason, performers: [] }));
  expect(await screen.findByText(message)).toBeTruthy();
});

it('lists qualified performers even when there is no slot', async () => {
  await showAvailability(() => ({ slots: [], reason: 'no_shift', performers: [lan] }));
  expect(await screen.findByRole('option', { name: 'Lan' })).toBeTruthy();
});

it('explains a fully booked day and keeps the taken times disabled', async () => {
  await showAvailability(() => ({
    slots: [{ ...slot, free: false }],
    reason: 'fully_booked',
    performers: [lan],
  }));
  expect(await screen.findByText('Đã kín lịch trong ngày này. Hãy chọn ngày khác.')).toBeTruthy();
  expect(screen.getByRole('button', { name: '14:30, đã kín' }).hasAttribute('disabled')).toBe(true);
});

const genericNoSlot = 'Không có khung giờ phù hợp. Hãy chọn ngày hoặc giờ khác.';

it('falls back to the generic message without a reason', async () => {
  await showAvailability(() => ({ slots: [], reason: null, performers: [] }));
  expect(await screen.findByText(genericNoSlot)).toBeTruthy();
});

it('accepts a response without reason or performers and lists performers from the slots', async () => {
  await showAvailability(() => ({ slots: [slot] }));
  await screen.findByRole('button', { name: '14:30' });
  expect(screen.getByRole('option', { name: 'Lan' })).toBeTruthy();
  expect(screen.queryByText(genericNoSlot)).toBeNull();
});

it.each([
  ['no_performer', 'Người làm đã chọn không làm được dịch vụ này. Hãy chọn người khác.'],
  [
    'no_shift',
    'Người làm đã chọn chưa có ca phù hợp trong ngày này. Hãy chọn người khác hoặc ngày khác.',
  ],
  [
    'fully_booked',
    'Người làm đã chọn đã kín lịch trong ngày này. Hãy chọn người khác hoặc ngày khác.',
  ],
])('explains %s as being about the chosen performer', async (reason, message) => {
  await showAvailability((call) =>
    new URLSearchParams(call.search).has('performerUserId')
      ? { slots: [], reason, performers: [lan] }
      : { slots: [slot], reason: null, performers: [lan] },
  );
  await screen.findByRole('option', { name: 'Lan' });
  change('Người làm', performerId);
  expect(await screen.findByText(message)).toBeTruthy();
});

const searchParams = (calls: Call[]) =>
  new URLSearchParams(calls.find(({ path }) => path === '/customers')?.search);

it('lists tenant customers for a manager, without branch or assignee filter', async () => {
  const calls = mockApi(read);
  const manager: Me = {
    ...me,
    isOwner: false,
    permissions: {
      'appointment.create': { ...all, all: false, branchIds: [branchId] },
      'customer.view': all,
    },
  };
  show(manager);
  change('Tìm khách', 'Ngọc');
  expect(await screen.findByRole('button', { name: /Ngọc.*09xx xxx 123/ })).toBeTruthy();
  expect(searchParams(calls).has('branchIds')).toBe(false);
  expect(searchParams(calls).has('assigneeUserId')).toBe(false);
});

it('sends no branch or assignee filter for the owner', async () => {
  const calls = mockApi(read);
  show();
  change('Tìm khách', 'Ngọc');
  await screen.findByRole('button', { name: /Ngọc.*09xx xxx 123/ });
  expect(searchParams(calls).has('branchIds')).toBe(false);
  expect(searchParams(calls).has('assigneeUserId')).toBe(false);
});

it('does not search without appointment.create', async () => {
  const calls = mockApi(read);
  show({ ...me, isOwner: false, permissions: { 'customer.view': all } });
  change('Tìm khách', 'Ngọc');
  await new Promise((resolve) => setTimeout(resolve, 400));
  expect(calls.some(({ path }) => path === '/customers')).toBe(false);
});

const busyStart = `${date}T16:00:00+07:00`;
const busyName = '16:00, đã kín, có thể đặt trùng';
const busySlot = { ...slot, startsAt: busyStart, free: false };
const overridable = (allowed: boolean) => (call: Call) =>
  call.path.endsWith('/availability')
    ? json({ slots: [slot, busySlot], overlapOverrideAllowed: allowed })
    : read(call);
async function fillBusy() {
  change('Cơ sở', branchId);
  await screen.findByRole('option', { name: 'Peel da' });
  change('Dịch vụ', serviceId);
  change('Tìm khách', 'Ngọc');
  fireEvent.click(await screen.findByRole('button', { name: /Ngọc.*09xx xxx 123/ }));
  fireEvent.click(await screen.findByRole('button', { name: busyName }));
}
const overlapDialog = () => screen.findByRole('dialog', { name: 'Đặt trùng lịch?' });
const pickReason = (dialog: HTMLElement, value: string) =>
  fireEvent.change(within(dialog).getByLabelText('Lý do đặt trùng'), { target: { value } });
const confirmed = { ...detail, status: 'confirmed' as const, performerUserId: performerId };

it('keeps a busy slot disabled when the override flag is false', async () => {
  mockApi(overridable(false));
  show(sale);
  change('Cơ sở', branchId);
  await screen.findByRole('option', { name: 'Peel da' });
  change('Dịch vụ', serviceId);
  const busy = await screen.findByRole('button', { name: '16:00, đã kín' });
  expect(busy.hasAttribute('disabled')).toBe(true);
  expect(screen.queryByText(/Giờ đã kín vẫn chọn được/)).toBeNull();
});

it('lets staff pick a busy slot when the override flag is true and explains it', async () => {
  mockApi(overridable(true));
  show(sale);
  await fillBusy();
  const busy = screen.getByRole('button', { name: busyName });
  expect(busy.hasAttribute('disabled')).toBe(false);
  expect(busy.getAttribute('aria-pressed')).toBe('true');
  expect(screen.getByText('Giờ đã kín vẫn chọn được; sẽ hỏi xác nhận trước khi lưu.')).toBeTruthy();
});

it('asks for a reason before saving a busy slot and sends the override fields', async () => {
  let attempts = 0;
  const calls = mockApi((call) =>
    call.method === 'POST'
      ? ++attempts === 1
        ? problem(409, 'SLOT_TAKEN')
        : json({})
      : overridable(true)(call),
  );
  const fetchMock = vi.mocked(fetch);
  show(sale);
  await fillBusy();
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  let dialog = await overlapDialog();
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Vẫn đặt' });
  expect(confirm.disabled).toBe(true);
  pickReason(dialog, 'customer_request');
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await screen.findByText('Giờ này vừa có người đặt, chọn giờ khác');
  expect(calls.find(({ method }) => method === 'POST')?.body).toEqual({
    branchId,
    serviceId,
    customerId,
    startsAt: busyStart,
    status: 'pending',
    overrideOverlap: true,
    overrideReasonCode: 'customer_request',
  });
  fireEvent.click(await screen.findByRole('button', { name: busyName }));
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  dialog = await overlapDialog();
  pickReason(dialog, 'customer_request');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn đặt' }));
  await waitFor(() => expect(attempts).toBe(2));
  const keys = fetchMock.mock.calls
    .map(([request]) => request as Request)
    .filter(({ method }) => method === 'POST')
    .map(({ headers }) => headers.get('Idempotency-Key'));
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});

it('cancelling the override dialog sends nothing and keeps the slot', async () => {
  const calls = mockApi(overridable(true));
  show(sale);
  await fillBusy();
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  const dialog = await overlapDialog();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull());
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
  expect(screen.getByRole('button', { name: busyName }).getAttribute('aria-pressed')).toBe('true');
});

it('saves a free slot without the override dialog even when overrides are allowed', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => (call.method === 'POST' ? json({}) : overridable(true)(call)));
  show(sale, close);
  await fill();
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull();
  expect(calls.find(({ method }) => method === 'POST')?.body).not.toHaveProperty('overrideOverlap');
});

it('moves an appointment onto a busy slot after confirming with a reason', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => (call.method === 'PATCH' ? json({}) : overridable(true)(call)));
  renderScreen(<AppointmentForm me={me} date={date} appointment={confirmed} onClose={close} />);
  fireEvent.click(await screen.findByRole('button', { name: busyName }));
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  const dialog = await overlapDialog();
  expect(calls.some(({ method }) => method === 'PATCH')).toBe(false);
  pickReason(dialog, 'parallel_service');
  fireEvent.click(within(dialog).getByRole('button', { name: 'Vẫn đặt' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toEqual({
    version: 2,
    startsAt: busyStart,
    overrideOverlap: true,
    overrideReasonCode: 'parallel_service',
  });
});

it('saves a note-only edit without the override dialog', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => (call.method === 'PATCH' ? json({}) : overridable(true)(call)));
  renderScreen(<AppointmentForm me={me} date={date} appointment={confirmed} onClose={close} />);
  await screen.findByRole('button', { name: busyName });
  change('Ghi chú nội bộ', 'Chỉ sửa ghi chú');
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull();
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toEqual({
    version: 2,
    internalNote: 'Chỉ sửa ghi chú',
  });
});

const exactFlag = {
  exactStartAllowed: true,
  startMode: 'exact' as const,
  slotStepMinutes: 15,
};
const exactRead = (call: Call) =>
  call.path.endsWith('/availability')
    ? json({
        slots: [slot, { ...slot, startsAt: `${date}T16:00:00+07:00`, free: false }],
        ...exactFlag,
      })
    : read(call);
async function fillExact() {
  change('Cơ sở', branchId);
  await screen.findByRole('option', { name: 'Peel da' });
  change('Dịch vụ', serviceId);
  change('Tìm khách', 'Ngọc');
  fireEvent.click(await screen.findByRole('button', { name: /Ngọc.*09xx xxx 123/ }));
  await screen.findByLabelText('Giờ cụ thể');
}
const exactField = () => screen.getByLabelText<HTMLInputElement>('Giờ cụ thể');

it.each([
  ['missing', {}],
  ['false', { exactStartAllowed: false, startMode: 'step', slotStepMinutes: 15 }],
] as const)(
  'keeps the slot grid without an exact time field when the flag is %s',
  async (_name, flag) => {
    const calls = mockApi((call) => {
      if (call.method === 'POST') return json({});
      if (call.path.endsWith('/availability'))
        return json({
          slots: [slot, { ...slot, startsAt: `${date}T16:00:00+07:00`, free: false }],
          ...flag,
        });
      return read(call);
    });
    show(sale);
    await fill();
    expect(screen.queryByLabelText('Giờ cụ thể')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
    await waitFor(() =>
      expect(calls.find(({ method }) => method === 'POST')?.body.startsAt).toBe(startsAt),
    );
  },
);

it('posts an off-grid exact start time without opening the override dialog', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => {
    if (call.method === 'POST') return json({});
    return exactRead(call);
  });
  show(sale, close);
  await fillExact();
  change('Giờ cụ thể', '09:17');
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull();
  expect(calls.find(({ method }) => method === 'POST')?.body.startsAt).toBe(
    '2026-11-15T02:17:00.000Z',
  );
});

it('reuses the slot grid selection when the typed exact time matches a slot', async () => {
  mockApi((call) => {
    if (call.method === 'POST') return json({});
    return exactRead(call);
  });
  show(sale);
  await fillExact();
  change('Giờ cụ thể', '14:30');
  expect(screen.getByRole('button', { name: 'Gửi chờ duyệt' }).hasAttribute('disabled')).toBe(
    false,
  );
  expect(screen.getByRole('button', { name: '14:30' }).getAttribute('aria-pressed')).toBe('true');
});

it('disables submit and sends nothing when the exact time field is cleared', async () => {
  const calls = mockApi((call) => {
    if (call.method === 'POST') return json({});
    return exactRead(call);
  });
  show(sale);
  await fillExact();
  change('Giờ cụ thể', '09:17');
  change('Giờ cụ thể', '');
  const submit = screen.getByRole('button', { name: 'Gửi chờ duyệt' });
  expect(submit.hasAttribute('disabled')).toBe(true);
  fireEvent.click(submit);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

it('mirrors a clicked slot in the exact field and clears it when the branch changes', async () => {
  mockApi(exactRead);
  show(sale);
  await fillExact();
  fireEvent.click(screen.getByRole('button', { name: '14:30' }));
  expect(exactField().value).toBe('14:30');
  change('Cơ sở', uid(3));
  await screen.findByRole('option', { name: 'Peel da' });
  change('Dịch vụ', serviceId);
  expect(await screen.findByLabelText('Giờ cụ thể')).toHaveProperty('value', '');
});

it('clears the exact time, refetches availability and keeps the idempotency key after SLOT_TAKEN', async () => {
  let attempts = 0;
  const calls = mockApi((call) => {
    if (call.method === 'POST') return ++attempts === 1 ? problem(409, 'SLOT_TAKEN') : json({});
    return exactRead(call);
  });
  const fetchMock = vi.mocked(fetch);
  show(sale);
  await fillExact();
  change('Giờ cụ thể', '09:17');
  const before = calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await screen.findByText('Giờ này vừa có người đặt, chọn giờ khác');
  await waitFor(() =>
    expect(calls.slice(before).map(({ path }) => path)).toEqual([
      '/appointments',
      '/appointments/availability',
    ]),
  );
  expect(exactField().value).toBe('');
  expect(screen.getByRole('button', { name: 'Gửi chờ duyệt' }).hasAttribute('disabled')).toBe(true);
  change('Giờ cụ thể', '09:17');
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await waitFor(() => expect(attempts).toBe(2));
  const keys = fetchMock.mock.calls
    .map(([request]) => request as Request)
    .filter(({ method }) => method === 'POST')
    .map(({ headers }) => headers.get('Idempotency-Key'));
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});

it('shows START_NOT_ON_STEP, clears the exact time, refetches availability and keeps the note', async () => {
  const calls = mockApi((call) => {
    if (call.method === 'POST') return problem(422, 'START_NOT_ON_STEP');
    return exactRead(call);
  });
  show(sale);
  await fillExact();
  change('Ghi chú nội bộ', 'Giữ ghi chú');
  change('Giờ cụ thể', '09:17');
  const before = calls.filter(({ path }) => path.endsWith('/availability')).length;
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await screen.findByText('Giờ này không khớp bước đặt lịch của cơ sở. Chọn giờ khác.');
  expect(exactField().value).toBe('');
  expect(screen.getByLabelText('Ghi chú nội bộ')).toHaveProperty('value', 'Giữ ghi chú');
  await waitFor(() =>
    expect(calls.filter(({ path }) => path.endsWith('/availability')).length).toBeGreaterThan(
      before,
    ),
  );
});

it('opens the override dialog for a typed busy grid time but not for an off-grid time', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => {
    if (call.method === 'POST') return json({});
    if (call.path.endsWith('/availability'))
      return json({
        slots: [slot, busySlot],
        ...exactFlag,
        overlapOverrideAllowed: true,
      });
    return read(call);
  });
  show(sale, close);
  await fillExact();
  change('Giờ cụ thể', '16:00');
  expect(screen.queryByText('Giờ này đã kín, chọn giờ khác.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  const dialog = await overlapDialog();
  fireEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull());
  change('Giờ cụ thể', '09:17');
  fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(screen.queryByRole('dialog', { name: 'Đặt trùng lịch?' })).toBeNull();
  expect(calls.find(({ method }) => method === 'POST')?.body).toMatchObject({
    startsAt: '2026-11-15T02:17:00.000Z',
  });
  expect(calls.find(({ method }) => method === 'POST')?.body).not.toHaveProperty('overrideOverlap');
});

it('prefills the exact field on an edit and patches an off-grid time with the availability exclusion', async () => {
  const close = vi.fn();
  const calls = mockApi((call) => {
    if (call.method === 'PATCH') return json({});
    return exactRead(call);
  });
  renderScreen(<AppointmentForm me={me} date={date} appointment={confirmed} onClose={close} />);
  await screen.findByLabelText('Giờ cụ thể');
  expect(exactField().value).toBe('14:30');
  change('Giờ cụ thể', '09:17');
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(calls.find(({ method }) => method === 'PATCH')?.body).toEqual({
    version: 2,
    startsAt: '2026-11-15T02:17:00.000Z',
  });
  expect(
    calls
      .filter(({ path }) => path.endsWith('/availability'))
      .every(({ search }) => new URLSearchParams(search).get('excludeAppointmentId') === detail.id),
  ).toBe(true);
});

it('updates the exact field when reapplying the latest appointment time after a conflict', async () => {
  let writes = 0;
  const latest = {
    ...confirmed,
    version: 3,
    startsAt: `${date}T10:00:00+07:00`,
    internalNote: 'Từ server',
  };
  mockApi((call) => {
    if (call.method === 'PATCH')
      return ++writes === 1 ? problem(409, 'VERSION_CONFLICT') : json({});
    if (call.path === `/appointments/${detail.id}`) return json(latest);
    return exactRead(call);
  });
  renderScreen(<AppointmentForm me={me} date={date} appointment={confirmed} onClose={vi.fn()} />);
  await screen.findByLabelText('Giờ cụ thể');
  change('Ghi chú nội bộ', 'Giữ thay đổi');
  fireEvent.click(screen.getByRole('button', { name: 'Lưu lịch hẹn' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Áp lại thay đổi?' }));
  expect(exactField().value).toBe('10:00');
});

it.each([
  [403, 'PERMISSION_DENIED', 'Bạn không có quyền thực hiện thao tác này'],
  [404, 'NOT_FOUND', 'Lịch hẹn không còn tồn tại hoặc bạn không có quyền xem.'],
] as const)(
  'shows a toast and loses access once on %s with the exact mock',
  async (status, code, message) => {
    const close = vi.fn();
    const accessLost = vi.fn();
    mockApi((call) => {
      if (call.method === 'POST') return problem(status, code);
      return exactRead(call);
    });
    renderScreen(
      <AppointmentForm me={sale} date={date} onClose={close} onAccessLost={accessLost} />,
    );
    await fillExact();
    change('Giờ cụ thể', '09:17');
    fireEvent.click(screen.getByRole('button', { name: 'Gửi chờ duyệt' }));
    expect(
      await within(screen.getByRole('region', { name: 'Thông báo' })).findByText(message),
    ).toBeTruthy();
    expect(accessLost).toHaveBeenCalledOnce();
  },
);

it('hides branches, availability and the exact field for a sale scoped to another branch', async () => {
  const calls = mockApi(read);
  const otherBranchSale: Me = {
    ...sale,
    permissions: {
      ...sale.permissions,
      'appointment.create': { ...all, all: false, branchIds: [uid(99)], assigned: false },
    },
  };
  show(otherBranchSale);
  expect(screen.queryByRole('option', { name: 'Cơ sở Q1' })).toBeNull();
  expect(screen.getByText('Không có cơ sở để tạo lịch')).toBeTruthy();
  expect(screen.queryByLabelText('Giờ cụ thể')).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls.some(({ path }) => path.endsWith('/availability'))).toBe(false);
});

it('links the exact time field to its hint and does not submit while not ready', async () => {
  const calls = mockApi((call) => {
    if (call.method === 'POST') return json({});
    return exactRead(call);
  });
  show(sale);
  await fillExact();
  const input = exactField();
  expect(input.getAttribute('type')).toBe('time');
  const hintId = input.getAttribute('aria-describedby');
  expect(hintId).toBeTruthy();
  expect(document.getElementById(hintId!)?.textContent).toBe(
    'Nhập giờ bất kỳ, ví dụ 09:17. Hệ thống kiểm tra giờ trống khi lưu.',
  );
  fireEvent.submit(input.closest('form')!);
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(calls.some(({ method }) => method === 'POST')).toBe(false);
});

it('shows a busy message and disables submit when an exact time matches a busy slot', async () => {
  mockApi((call) => {
    if (call.method === 'POST') return json({});
    return exactRead(call);
  });
  show(sale);
  await fillExact();
  change('Giờ cụ thể', '16:00');
  const message = await screen.findByText('Giờ này đã kín, chọn giờ khác.');
  expect(message.getAttribute('role')).toBe('status');
  const input = exactField();
  expect(input.getAttribute('aria-invalid')).toBe('true');
  expect((input.getAttribute('aria-describedby') ?? '').split(' ')).toContain(message.id);
  expect(screen.getByRole('button', { name: 'Gửi chờ duyệt' }).hasAttribute('disabled')).toBe(true);
  change('Giờ cụ thể', '09:17');
  expect(screen.queryByText('Giờ này đã kín, chọn giờ khác.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Gửi chờ duyệt' }).hasAttribute('disabled')).toBe(
    false,
  );
});

it.each([false, true])(
  'keeps a note-only exact edit clean when the current time is busy (override %s)',
  async (overrideAllowed) => {
    const existingBusySlot = { ...slot, free: false };
    const targetBusySlot = {
      ...slot,
      startsAt: `${date}T16:00:00+07:00`,
      performers: slot.performers.map((person) => ({ ...person, free: false })),
    };
    mockApi((call) => {
      if (call.method === 'PATCH') return json({});
      if (call.path.endsWith('/availability'))
        return json({
          slots: [existingBusySlot, targetBusySlot],
          ...exactFlag,
          overlapOverrideAllowed: overrideAllowed,
        });
      return read(call);
    });
    renderScreen(<AppointmentForm me={me} date={date} appointment={confirmed} onClose={vi.fn()} />);
    await screen.findByLabelText('Giờ cụ thể');
    const input = exactField();
    expect(input.value).toBe('14:30');
    expect(screen.queryByText('Giờ này đã kín, chọn giờ khác.')).toBeNull();
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
    change('Ghi chú nội bộ', 'Chỉ sửa ghi chú');
    expect(screen.getByRole('button', { name: 'Lưu lịch hẹn' }).hasAttribute('disabled')).toBe(
      false,
    );
    expect(screen.queryByText('Giờ này đã kín, chọn giờ khác.')).toBeNull();
    expect(input.getAttribute('aria-invalid')).not.toBe('true');
    change('Giờ cụ thể', '16:00');
    expect(await screen.findByText('Giờ này đã kín, chọn giờ khác.')).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');
  },
);
