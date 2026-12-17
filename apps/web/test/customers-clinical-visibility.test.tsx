// @vitest-environment jsdom
// S13-03c; invariants 2, 7: the toggle "Khách xem được / Chỉ nội bộ" on every note and photo. It
// shows what the API said, sends the other value, locks while it runs and never repeats the note.
import type { CustomerClinical } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClinicalRecord } from '../components/customers/clinical-record';
import { CLINICAL_KEY } from '../lib/customers/clinical';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (...permissions: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(permissions.map((p) => [p, SCOPE])),
});
const writer = meWith('customer.view', 'customer.clinical.view', 'customer.clinical.note');
const reader = meWith('customer.view', 'customer.clinical.view');
const ID = uid(70);
const NOTE_A = uid(83);
const NOTE_B = uid(84);
const PHOTO = uid(85);
const SECRET = 'Dị ứng phấn hoa, kín đáo';
const staff = { id: uid(5), name: 'BS Lan' };
const note = (id: string, body: string, visibility: string) => ({
  id,
  customerId: ID,
  kind: 'doctor_note',
  body,
  branchId: uid(2),
  author: staff,
  appointmentId: null,
  visibility,
  createdAt: '2026-10-21T02:00:00.000Z',
});
const photo = (visibility: string) => ({
  id: PHOTO,
  customerId: ID,
  kind: 'before',
  mimeType: 'image/jpeg',
  sizeBytes: 1000,
  takenOn: '2026-10-01',
  uploadedBy: staff,
  appointmentId: null,
  visibility,
  createdAt: '2026-10-01T02:00:00.000Z',
});
const record = (over: Record<string, unknown> = {}) =>
  ({
    customerId: ID,
    consent: {
      id: uid(80),
      status: 'granted',
      textVersion: 'v3',
      method: 'staff_attested',
      branchId: uid(2),
      recordedBy: { id: uid(4), name: 'Lễ Tân A' },
      recordedAt: '2026-10-05T03:00:00.000Z',
    },
    profile: null,
    mergedProfiles: [],
    notes: [note(NOTE_A, SECRET, 'internal'), note(NOTE_B, 'Ghi chú thứ hai', 'customer')],
    notesNextCursor: null,
    photos: [photo('internal')],
    metrics: [],
    ...over,
  }) as CustomerClinical;

function setup(options: { me?: unknown; put?: (c: Call) => Response | Promise<Response> } = {}) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? writer);
    if (c.method === 'PUT' && c.path === `/customers/${ID}/clinical/visibility`)
      return options.put?.(c) ?? json({ ...c.body, changed: true });
    return undefined;
  });
}
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
const noteToggle = (state: string) =>
  screen.findByRole('button', {
    name: `Hiển thị với khách của Ghi chú bác sỹ ngày 21/10: ${state}`,
  });
const photoToggle = () =>
  screen.findByRole('button', { name: /^Hiển thị với khách của Ảnh Trước · 01\/10\/2026/ });

describe('the toggle on a note', () => {
  it('shows the stored state, sends the other value, and says which is pressed', async () => {
    const calls = setup();
    renderScreen(<ClinicalRecord record={record()} />);
    const internal = await noteToggle('Chỉ nội bộ');
    const shown = await noteToggle('Khách xem được');
    expect(internal.getAttribute('aria-pressed')).toBe('false');
    expect(shown.getAttribute('aria-pressed')).toBe('true');
    expect(internal.textContent).toBe('Chỉ nội bộ');
    expect(shown.textContent).toBe('Khách xem được');
    await userEvent.click(internal);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toEqual({
      itemKind: 'note',
      itemId: NOTE_A,
      visibility: 'customer',
    });
    await userEvent.click(shown);
    await waitFor(() => expect(puts(calls)).toHaveLength(2));
    expect(puts(calls)[1]?.body).toEqual({
      itemKind: 'note',
      itemId: NOTE_B,
      visibility: 'internal',
    });
  });

  it('is locked while the request runs (one press, one request)', async () => {
    let release: () => void = () => {};
    const calls = setup({
      put: (c) =>
        new Promise<Response>((resolve) => {
          release = () => resolve(json({ ...c.body, changed: true }));
        }),
    });
    renderScreen(<ClinicalRecord record={record()} />);
    const button = await noteToggle('Chỉ nội bộ');
    await userEvent.click(button);
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(true));
    await userEvent.click(button);
    expect(puts(calls)).toHaveLength(1);
    release();
    await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
  });

  it.each([
    [
      409,
      'CONSENT_REQUIRED',
      'Khách chưa đồng ý xử lý dữ liệu sức khỏe. Vui lòng cập nhật tại thẻ Đồng ý.',
    ],
    [409, 'SESSION_NOT_STARTED', 'Buổi làm chưa bắt đầu nên chưa đổi được.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền đổi hiển thị mục này.'],
    [404, 'NOT_FOUND', 'Bạn không có quyền đổi hiển thị mục này.'],
    [500, 'INTERNAL', 'Chưa đổi được. Hãy thử lại.'],
  ] as const)('%s %s: its sentence, never the note text', async (status, code, sentence) => {
    setup({ put: () => problem(status, code) });
    renderScreen(<ClinicalRecord record={record()} />);
    await userEvent.click(await noteToggle('Chỉ nội bộ'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe(sentence);
    expect(alert.textContent).not.toContain(SECRET);
  });
});

describe('a version conflict', () => {
  it('409 VERSION_CONFLICT reads the record again once', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetch = vi.spyOn(client, 'refetchQueries');
    setup({ put: () => problem(409, 'VERSION_CONFLICT') });
    renderScreen(<ClinicalRecord record={record()} />, client);
    await userEvent.click(await noteToggle('Chỉ nội bộ'));
    await screen.findByRole('alert');
    expect(refetch).toHaveBeenCalledTimes(1);
    expect(refetch).toHaveBeenCalledWith({
      queryKey: [...CLINICAL_KEY(ID), 'record'],
      type: 'active',
    });
  });

  it('a 500 does not read the record again', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetch = vi.spyOn(client, 'refetchQueries');
    setup({ put: () => problem(500, 'INTERNAL') });
    renderScreen(<ClinicalRecord record={record()} />, client);
    await userEvent.click(await noteToggle('Chỉ nội bộ'));
    await screen.findByRole('alert');
    expect(refetch).not.toHaveBeenCalled();
  });
});

describe('the toggle on a photo', () => {
  it('sends the photo id and the other value', async () => {
    const calls = setup();
    renderScreen(<ClinicalRecord record={record()} />);
    const button = await photoToggle();
    expect(button.getAttribute('aria-pressed')).toBe('false');
    await userEvent.click(button);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toEqual({
      itemKind: 'photo',
      itemId: PHOTO,
      visibility: 'customer',
    });
  });

  it('a photo shown to the customer is pressed and says so', async () => {
    setup();
    renderScreen(<ClinicalRecord record={record({ photos: [photo('customer')] })} />);
    const button = await photoToggle();
    expect(button.getAttribute('aria-pressed')).toBe('true');
    expect(button.textContent).toBe('Khách xem được');
  });
});

describe('without customer.clinical.note', () => {
  it('a badge with the state, no button, no request', async () => {
    const calls = setup({ me: reader });
    renderScreen(<ClinicalRecord record={record()} />);
    await screen.findByText(new RegExp(SECRET));
    await waitFor(() => expect(screen.getAllByText('Chỉ nội bộ')).toHaveLength(2));
    expect(screen.getAllByText('Khách xem được')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /^Hiển thị với khách/ })).toBeNull();
    expect(puts(calls)).toHaveLength(0);
  });

  it('while /me is not answered yet it is a badge too (nothing to press)', () => {
    mockApi(() => new Promise<Response>(() => {}));
    renderScreen(<ClinicalRecord record={record()} />);
    expect(screen.queryByRole('button', { name: /^Hiển thị với khách/ })).toBeNull();
  });
});
