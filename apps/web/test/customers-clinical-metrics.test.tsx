// @vitest-environment jsdom
// S13-03c; invariants 2, 7: skin score + pigment level per started session. The sessions are the
// customer's appointments already checked in or later; the server decides the rest. Client-side
// invalid input is never sent; no sentence repeats a value; no phone number is shown.
import type { CustomerClinical } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ClinicalRecord } from '../components/customers/clinical-record';
import { CLINICAL_KEY } from '../lib/customers/clinical';
import { CONSENT_KEY } from '../lib/customers/consents';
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
const writer = meWith(
  'customer.view',
  'customer.clinical.view',
  'customer.clinical.note',
  'appointment.view',
);
const reader = meWith('customer.view', 'customer.clinical.view');
const ID = uid(70);
const FACIAL = uid(60);
const PEEL = uid(61);
const PENDING = uid(62);
const CANCELLED = uid(63);
const PHONE = '+84901234567';
const staff = { id: uid(5), name: 'BS Lan' };
const consentEntry = {
  id: uid(80),
  status: 'granted',
  textVersion: 'v3',
  method: 'staff_attested',
  branchId: uid(2),
  recordedBy: { id: uid(4), name: 'Lễ Tân A' },
  recordedAt: '2026-10-05T03:00:00.000Z',
};
const appointment = (id: string, status: string, serviceName: string, day: string) => ({
  id,
  status,
  serviceName,
  branchId: uid(2),
  startsAt: `2026-10-${day}T03:00:00.000Z`,
  endsAt: `2026-10-${day}T04:00:00.000Z`,
  version: 1,
  customer: { id: ID },
  contactPhoneE164: PHONE,
});
const SESSIONS = [
  appointment(FACIAL, 'completed', 'Facial', '05'),
  appointment(PEEL, 'in_progress', 'Peel da', '07'),
  appointment(PENDING, 'pending', 'Massage', '09'),
  appointment(CANCELLED, 'cancelled', 'Tắm trắng', '10'),
];
const metricsRow = (appointmentId: string, over: Record<string, unknown> = {}) => ({
  id: uid(90),
  customerId: ID,
  appointmentId,
  skinScore: 60,
  pigmentLevel: 'high',
  version: 3,
  updatedBy: staff,
  updatedAt: '2026-10-06T02:00:00.000Z',
  ...over,
});
const record = (metrics: unknown[] = []) =>
  ({
    customerId: ID,
    consent: consentEntry,
    profile: null,
    mergedProfiles: [],
    notes: [],
    notesNextCursor: null,
    photos: [],
    metrics,
  }) as CustomerClinical;

interface Options {
  me?: unknown;
  sessions?: unknown[];
  /** Answers the session list instead of `sessions`. */
  list?: (c: Call) => Response;
  put?: (c: Call) => Response;
}
function setup(options: Options = {}) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? writer);
    if (c.path === `/customers/${ID}/appointments`)
      return options.list?.(c) ?? json({ items: options.sessions ?? SESSIONS, nextCursor: null });
    if (c.method === 'PUT' && c.path.startsWith(`/customers/${ID}/clinical/sessions/`))
      return (
        options.put?.(c) ?? json({ id: uid(91), version: 1, updatedAt: '2026-10-08T00:00:00.000Z' })
      );
    return undefined;
  });
}
const puts = (calls: Call[]) => calls.filter((c) => c.method === 'PUT');
const formOf = (name: string) => screen.findByRole('form', { name: `Chỉ số da buổi ${name}` });
const anyForm = () => screen.queryAllByRole('form', { name: /^Chỉ số da buổi/ });
const FACIAL_FORM = '05/10/2026 · Facial';
const PEEL_FORM = '07/10/2026 · Peel da';
const fill = (form: HTMLElement, score: string, pigment: string | null) => {
  fireEvent.change(within(form).getByLabelText('Điểm da (0-100)'), { target: { value: score } });
  if (pigment !== null)
    fireEvent.change(within(form).getByLabelText('Mức sắc tố'), { target: { value: pigment } });
};
const save = (form: HTMLElement) =>
  userEvent.click(within(form).getByRole('button', { name: 'Lưu chỉ số' }));

describe('the sessions listed', () => {
  it('only checked-in, in-progress or completed ones, by date and service, never a phone', async () => {
    setup();
    renderScreen(<ClinicalRecord record={record()} />);
    await formOf(FACIAL_FORM);
    await formOf(PEEL_FORM);
    expect(anyForm()).toHaveLength(2);
    expect(screen.queryByText(/Massage/)).toBeNull();
    expect(screen.queryByText(/Tắm trắng/)).toBeNull();
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('901234567');
    expect(text).not.toContain('0901');
  });

  it('none started: its sentence', async () => {
    setup({ sessions: [SESSIONS[2], SESSIONS[3]] });
    renderScreen(<ClinicalRecord record={record()} />);
    expect(await screen.findByText('Chưa có buổi nào đã bắt đầu.')).toBeTruthy();
    expect(anyForm()).toHaveLength(0);
  });

  it.each([
    [403, 'PERMISSION_DENIED'],
    [404, 'NOT_FOUND'],
    [500, 'INTERNAL'],
  ] as const)('the list answers %s %s: one sentence, no crash', async (status, code) => {
    setup({ list: () => problem(status, code) });
    renderScreen(<ClinicalRecord record={record([metricsRow(FACIAL)])} />);
    expect(await screen.findByText('Không tải được danh sách buổi làm.')).toBeTruthy();
    expect(anyForm()).toHaveLength(0);
    expect(screen.getByRole('heading', { name: 'Chỉ số da theo buổi làm' })).toBeTruthy();
  });

  it('follows the cursor: a started session on a later page still has its form', async () => {
    const calls = setup({
      list: (c) =>
        new URLSearchParams(c.search).get('cursor') === 'p2'
          ? json({ items: [SESSIONS[0], SESSIONS[1]], nextCursor: null })
          : json({ items: [SESSIONS[2], SESSIONS[3]], nextCursor: 'p2' }),
    });
    renderScreen(<ClinicalRecord record={record()} />);
    await formOf(FACIAL_FORM);
    await formOf(PEEL_FORM);
    expect(anyForm()).toHaveLength(2);
    const lists = calls.filter((c) => c.path === `/customers/${ID}/appointments`);
    expect(lists).toHaveLength(2);
    expect(new URLSearchParams(lists[0]?.search).get('limit')).toBe('50');
  });

  it('a cursor that never ends stops at the cap and lists each session once', async () => {
    const calls = setup({ list: () => json({ items: [SESSIONS[0]], nextCursor: 'again' }) });
    renderScreen(<ClinicalRecord record={record()} />);
    await formOf(FACIAL_FORM);
    await waitFor(() =>
      expect(calls.filter((c) => c.path === `/customers/${ID}/appointments`)).toHaveLength(20),
    );
    expect(anyForm()).toHaveLength(1);
  });

  it('a session of a merged customer (listed under the kept one) works the same', async () => {
    const merged = {
      ...appointment(PEEL, 'completed', 'Peel da', '07'),
      customer: { id: uid(71) },
    };
    const calls = setup({ sessions: [merged] });
    renderScreen(<ClinicalRecord record={record()} />);
    const form = await formOf(PEEL_FORM);
    fill(form, '55', 'low');
    await save(form);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.path).toBe(`/customers/${ID}/clinical/sessions/${PEEL}/metrics`);
  });
});

describe('saving the metrics of a session', () => {
  it('a new row sends version 0, the score and the pigment level', async () => {
    const calls = setup();
    renderScreen(<ClinicalRecord record={record()} />);
    const form = await formOf(FACIAL_FORM);
    fill(form, '72', 'medium');
    await save(form);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.path).toBe(`/customers/${ID}/clinical/sessions/${FACIAL}/metrics`);
    expect(puts(calls)[0]?.body).toEqual({ version: 0, skinScore: 72, pigmentLevel: 'medium' });
    expect(await screen.findByText('Đã lưu chỉ số da.')).toBeTruthy();
  });

  it('an existing row shows its values and sends its version', async () => {
    const calls = setup();
    renderScreen(<ClinicalRecord record={record([metricsRow(FACIAL)])} />);
    const form = await formOf(FACIAL_FORM);
    expect((within(form).getByLabelText('Điểm da (0-100)') as HTMLInputElement).value).toBe('60');
    expect((within(form).getByLabelText('Mức sắc tố') as HTMLSelectElement).value).toBe('high');
    fill(form, '65', null);
    await save(form);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.body).toEqual({ version: 3, skinScore: 65, pigmentLevel: 'high' });
  });

  it('two sessions have independent forms', async () => {
    const calls = setup();
    renderScreen(<ClinicalRecord record={record()} />);
    const first = await formOf(FACIAL_FORM);
    const second = await formOf(PEEL_FORM);
    fill(first, '80', 'low');
    expect((within(second).getByLabelText('Điểm da (0-100)') as HTMLInputElement).value).toBe('');
    await save(first);
    await waitFor(() => expect(puts(calls)).toHaveLength(1));
    expect(puts(calls)[0]?.path).toContain(FACIAL);
  });

  it.each([['101'], ['-1'], ['7.5'], [''], ['abc']])(
    'score "%s" is refused on the client: its sentence, no request',
    async (score) => {
      const calls = setup();
      renderScreen(<ClinicalRecord record={record()} />);
      const form = await formOf(FACIAL_FORM);
      fill(form, score, 'low');
      await save(form);
      expect(
        await within(form).findByText('Nhập điểm da là số nguyên từ 0 đến 100 và chọn mức sắc tố.'),
      ).toBeTruthy();
      expect(puts(calls)).toHaveLength(0);
    },
  );

  it('no pigment level chosen is refused on the client', async () => {
    const calls = setup();
    renderScreen(<ClinicalRecord record={record()} />);
    const form = await formOf(FACIAL_FORM);
    fill(form, '50', null);
    await save(form);
    expect(await within(form).findByRole('alert')).toBeTruthy();
    expect(puts(calls)).toHaveLength(0);
  });

  it.each([
    [
      409,
      'VERSION_CONFLICT',
      'Chỉ số buổi này vừa được người khác sửa. Đã tải lại, hãy kiểm tra rồi lưu lại.',
    ],
    [409, 'SESSION_NOT_STARTED', 'Buổi làm chưa bắt đầu nên chưa ghi chỉ số được.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền ghi chỉ số cho khách này.'],
    [404, 'NOT_FOUND', 'Bạn không có quyền ghi chỉ số cho khách này.'],
    [500, 'INTERNAL', 'Chưa lưu được. Hãy thử lại.'],
  ] as const)('%s %s: its sentence, never the value', async (status, code, sentence) => {
    setup({ put: () => problem(status, code) });
    renderScreen(<ClinicalRecord record={record()} />);
    const form = await formOf(FACIAL_FORM);
    fill(form, '73', 'high');
    await save(form);
    expect(await within(form).findByText(sentence)).toBeTruthy();
    expect(within(form).getByRole('alert').textContent).not.toContain('73');
  });

  it('409 VERSION_CONFLICT reads the record again (once), not on other errors', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const refetch = vi.spyOn(client, 'refetchQueries');
    setup({ put: () => problem(409, 'VERSION_CONFLICT') });
    renderScreen(<ClinicalRecord record={record([metricsRow(FACIAL)])} />, client);
    const form = await formOf(FACIAL_FORM);
    fill(form, '70', 'low');
    await save(form);
    await within(form).findByRole('alert');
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
    const form = await formOf(FACIAL_FORM);
    fill(form, '70', 'low');
    await save(form);
    await within(form).findByRole('alert');
    expect(refetch).not.toHaveBeenCalled();
  });

  it('409 CONSENT_REQUIRED: the record leaves the cache and the consents are read again', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    setup({ put: () => problem(409, 'CONSENT_REQUIRED') });
    renderScreen(<ClinicalRecord record={record()} />, client);
    const form = await formOf(FACIAL_FORM);
    // Seeded after the render: <SignedIn> resets the query cache when it mounts.
    client.setQueryData([...CLINICAL_KEY(ID), 'record'], { customerId: ID });
    client.setQueryData(CONSENT_KEY(ID), { customerId: ID });
    fill(form, '70', 'low');
    await save(form);
    await waitFor(() =>
      expect(client.getQueryCache().findAll({ queryKey: CLINICAL_KEY(ID) })).toHaveLength(0),
    );
    expect(client.getQueryState(CONSENT_KEY(ID))?.isInvalidated).toBe(true);
  });
});

describe('without customer.clinical.note', () => {
  it('shows the saved values and offers no form', async () => {
    const calls = setup({ me: reader });
    renderScreen(<ClinicalRecord record={record([metricsRow(FACIAL)])} />);
    expect(await screen.findByText(/điểm da 60 · sắc tố Cao/)).toBeTruthy();
    expect(anyForm()).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Lưu chỉ số' })).toBeNull();
    // The session list is not even asked for.
    expect(calls.some((c) => c.path === `/customers/${ID}/appointments`)).toBe(false);
  });
});
