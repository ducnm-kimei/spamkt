// @vitest-environment jsdom
// S3-18i; US-CUS-09; brainstorm §3.11; invariants 2, 7, 8: the "Hồ sơ da & sức khỏe" tab. No API
// without customer.clinical.view, no /clinical without a consent in force, one read per opening (each
// is an audit row), nothing refetched behind the user and nothing left in the cache after leaving.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerProfile } from '../components/customers/customer-profile';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/khach-hang',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (...permissions: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(permissions.map((p) => [p, SCOPE])),
});
const sale = meWith('customer.view');
const doctor = meWith('customer.view', 'customer.clinical.view');
const ID = uid(70);
const SKIN = 'Da hỗn hợp, thiếu ẩm nhẹ';
const NOTE = 'Duy trì phục hồi\nhàng rào bảo vệ da.';
const MERGED_SKIN = 'Da dầu vùng chữ T';

const profile = {
  id: ID,
  mergedFromId: null,
  version: 1,
  fullName: 'Nguyễn Thu Hà',
  displayName: 'Thu Hà',
  phone: '09xx xxx 567',
  birthDate: null,
  gender: 'female',
  address: null,
  source: 'zalo',
  tier: 'loyal',
  stage: 'consulting',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
  assignees: [],
  tags: [],
  customFields: {},
  identities: [],
  conversations: [],
  canEdit: false,
  avatarUrl: null,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
};
const consentEntry = (status: 'granted' | 'withdrawn') => ({
  id: uid(80),
  status,
  textVersion: 'v3',
  method: 'staff_attested',
  branchId: uid(2),
  recordedBy: { id: uid(4), name: 'Lễ Tân A' },
  recordedAt: '2026-10-05T03:00:00.000Z',
});
const consents = (status: 'granted' | 'withdrawn' | null) => {
  const effective = status === null ? null : consentEntry(status);
  return {
    customerId: ID,
    effective,
    currentTextVersion: 'v3',
    history: effective ? [effective] : [],
  };
};
const clinicalProfile = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(n),
  customerId: ID,
  version: 2,
  skinCondition: SKIN,
  allergies: null,
  contraindications: 'Tránh retinol 48 giờ trước peel',
  updatedBy: { id: uid(5), name: 'BS Lan' },
  updatedAt: '2026-10-20T02:00:00.000Z',
  ...over,
});
const clinical = {
  customerId: ID,
  consent: consentEntry('granted'),
  profile: clinicalProfile(81),
  mergedProfiles: [
    clinicalProfile(82, {
      customerId: uid(71),
      skinCondition: MERGED_SKIN,
      contraindications: null,
    }),
  ],
  notes: [
    {
      id: uid(83),
      customerId: ID,
      kind: 'doctor_note',
      body: NOTE,
      branchId: uid(2),
      author: { id: uid(5), name: 'BS Lan' },
      appointmentId: null,
      visibility: 'internal',
      createdAt: '2026-10-21T02:00:00.000Z',
    },
  ],
  notesNextCursor: null,
  photos: [
    {
      id: uid(84),
      customerId: ID,
      kind: 'before',
      mimeType: 'image/jpeg',
      sizeBytes: 1000,
      takenOn: '2026-10-01',
      uploadedBy: { id: uid(5), name: 'BS Lan' },
      appointmentId: null,
      visibility: 'internal',
      createdAt: '2026-10-01T02:00:00.000Z',
    },
  ],
  metrics: [],
};

interface Options {
  me?: unknown;
  consent?: 'granted' | 'withdrawn' | null | (() => 'granted' | 'withdrawn' | null);
  clinicalResponse?: () => Response;
}
function setup(options: Options = {}) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? doctor);
    if (c.path === `/customers/${ID}`) return json(profile);
    if (c.path === `/customers/${ID}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: [] });
    if (c.path === `/customers/${ID}/consents`)
      return json(
        consents(
          typeof options.consent === 'function'
            ? options.consent()
            : options.consent === undefined
              ? 'granted'
              : options.consent,
        ),
      );
    if (c.path === `/customers/${ID}/clinical`)
      return options.clinicalResponse?.() ?? json(clinical);
    return undefined;
  });
}
const clinicalReads = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/customers/${ID}/clinical`).length;
const openTab = async (name: string) => {
  await userEvent.click(await screen.findByRole('tab', { name }));
};
const LOCK = 'Mỗi lần xem được ghi nhật ký. Cần quyền riêng và đồng ý của khách.';
const NO_CONSENT = 'Khách chưa đồng ý xử lý dữ liệu sức khỏe. Vui lòng cập nhật tại thẻ Đồng ý.';

/** Nothing clinical left anywhere in the query or mutation cache. */
function expectCacheClean(client: QueryClient) {
  expect(client.getQueryCache().findAll({ queryKey: ['customers', 'clinical'] })).toEqual([]);
  const kept = JSON.stringify([
    ...client
      .getQueryCache()
      .getAll()
      .map((q) => q.state.data),
    ...client
      .getMutationCache()
      .getAll()
      .map((m) => m.state.data),
  ]);
  expect(kept).not.toContain('Da hỗn hợp');
  expect(kept).not.toContain('Duy trì phục hồi');
}

const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

describe('clinical tab gate', () => {
  it('without customer.clinical.view: the sentence, and no /clinical or /consents call', async () => {
    const calls = setup({ me: sale });
    renderScreen(<CustomerProfile id={ID} />);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText('Bạn không có quyền xem dữ liệu da & sức khỏe.')).toBeTruthy();
    expect(screen.getByText(LOCK)).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.some((c) => /\/clinical|\/consents/.test(c.path))).toBe(false);
  });

  it.each([null, 'withdrawn'] as const)(
    'consent %s: reads /consents but never /clinical',
    async (consent) => {
      const calls = setup({ consent });
      renderScreen(<CustomerProfile id={ID} />);
      await openTab('Hồ sơ da & sức khỏe');
      expect(await screen.findByText(NO_CONSENT)).toBeTruthy();
      expect(screen.getByText(LOCK)).toBeTruthy();
      expect(calls.some((c) => c.method === 'GET' && c.path === `/customers/${ID}/consents`)).toBe(
        true,
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(clinicalReads(calls)).toBe(0);
    },
  );
});

describe('clinical tab read and cache rules', () => {
  it('one read per opening, no refetch on focus/online, nothing cached after leaving', async () => {
    const client = newClient();
    const calls = setup();
    renderScreen(<CustomerProfile id={ID} />, client);
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(clinicalReads(calls)).toBe(0);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(clinicalReads(calls)).toBe(1);
    expect(screen.getByText(LOCK)).toBeTruthy();
    expect(screen.getByText('Đã có đồng ý · phiên bản v3 · 05/10/2026')).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Đánh giá chuyên môn' })).toBeTruthy();
    // Kept allergies, merged allergies and merged contraindications are empty.
    expect(screen.getAllByText('Chưa ghi nhận')).toHaveLength(3);
    expect(screen.getAllByText('Cập nhật bởi BS Lan · 20/10/2026')).toHaveLength(2);
    expect(screen.getByRole('heading', { name: 'Từ hồ sơ đã gộp' })).toBeTruthy();
    expect(screen.getByText(MERGED_SKIN)).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Ghi chú bác sỹ / buổi làm' })).toBeTruthy();
    const note = screen.getByText(/BS Lan · Ghi chú bác sỹ:/);
    expect(note.textContent).toBe(`21/10 · BS Lan · Ghi chú bác sỹ: ${NOTE}`);
    expect(note.className).toContain('whitespace-pre-wrap');
    expect(screen.getByText('1 ảnh')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Sửa|Thêm|Xóa/ })).toBeNull();

    act(() => {
      window.dispatchEvent(new Event('focus'));
      window.dispatchEvent(new Event('visibilitychange'));
      window.dispatchEvent(new Event('online'));
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(clinicalReads(calls)).toBe(1);

    await openTab('Tổng quan');
    await waitFor(() => expect(screen.queryByText(SKIN)).toBeNull());
    expectCacheClean(client);

    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(clinicalReads(calls)).toBe(2);
  });

  it('unmounting the profile on the skin tab leaves the cache clean', async () => {
    const client = newClient();
    const calls = setup();
    const view = renderScreen(<CustomerProfile id={ID} />, client);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(clinicalReads(calls)).toBe(1);
    view.unmount();
    expectCacheClean(client);
  });

  it('409 CONSENT_REQUIRED says the consent sentence', async () => {
    setup({ clinicalResponse: () => problem(409, 'CONSENT_REQUIRED') });
    renderScreen(<CustomerProfile id={ID} />);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(NO_CONSENT)).toBeTruthy();
    expect(screen.queryByText(SKIN)).toBeNull();
  });

  it('500: the error and "Thử lại", no skin text; retrying reads once more', async () => {
    let fail = true;
    const calls = setup({
      clinicalResponse: () => (fail ? problem(500, 'INTERNAL') : json(clinical)),
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText('Không mở được hồ sơ da.')).toBeTruthy();
    expect(screen.queryByText(SKIN)).toBeNull();
    expect(screen.queryByText('Đánh giá chuyên môn')).toBeNull();
    expect(clinicalReads(calls)).toBe(1);
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(clinicalReads(calls)).toBe(2);
  });

  it('consent withdrawn then granted while open: the record is dropped and read again', async () => {
    const client = newClient();
    let consent: 'granted' | 'withdrawn' = 'granted';
    const calls = setup({ consent: () => consent });
    renderScreen(<CustomerProfile id={ID} />, client);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(clinicalReads(calls)).toBe(1);

    consent = 'withdrawn';
    await act(() => client.invalidateQueries({ queryKey: ['customers', 'consents', ID] }));
    expect(await screen.findByText(NO_CONSENT)).toBeTruthy();
    expect(screen.queryByText(SKIN)).toBeNull();
    // The disabled observer may keep an empty query entry; no record data may remain in it.
    await waitFor(() =>
      expect(
        client
          .getQueryCache()
          .findAll({ queryKey: ['customers', 'clinical'] })
          .map((q) => q.state.data),
      ).toEqual(expect.not.arrayContaining([expect.anything()])),
    );
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      ),
    ).not.toContain('Da hỗn hợp');

    consent = 'granted';
    await act(() => client.invalidateQueries({ queryKey: ['customers', 'consents', ID] }));
    await waitFor(() => expect(screen.queryByText(NO_CONSENT)).toBeNull());
    // The old record must not flash back: a new (audited) read happens before anything is shown.
    expect(screen.queryByText(SKIN)).toBeNull();
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(clinicalReads(calls)).toBe(2);
  });

  it.each([403, 404])('%s: the not-found sentence, no "Thử lại", no skin text', async (status) => {
    setup({ clinicalResponse: () => problem(status, status === 403 ? 'FORBIDDEN' : 'NOT_FOUND') });
    renderScreen(<CustomerProfile id={ID} />);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText('Không tìm thấy hồ sơ trong phạm vi của bạn.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
    expect(screen.queryByText('Không mở được hồ sơ da.')).toBeNull();
    expect(screen.queryByText(SKIN)).toBeNull();
  });

  it('notesNextCursor set: a line says older notes are not shown', async () => {
    setup({ clinicalResponse: () => json({ ...clinical, notesNextCursor: 'cursor-1' }) });
    renderScreen(<CustomerProfile id={ID} />);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(screen.getByText('Còn ghi chú cũ hơn chưa hiển thị.')).toBeTruthy();
  });

  it('notesNextCursor null: no older-notes line', async () => {
    setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openTab('Hồ sơ da & sức khỏe');
    expect(await screen.findByText(SKIN)).toBeTruthy();
    expect(screen.queryByText('Còn ghi chú cũ hơn chưa hiển thị.')).toBeNull();
  });
});
