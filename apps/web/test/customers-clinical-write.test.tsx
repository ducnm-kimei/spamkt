// @vitest-environment jsdom
// S3-18j; US-CUS-09; brainstorm §3.12; invariants 2, 3, 7, 8: writing the skin/health record.
// The buttons follow customer.clinical.note (the API checks again); a profile edit sends the
// version read and only what changed; notes are append-only; older notes are read (and audited)
// only on request; no clinical text stays in the query or mutation cache after leaving the tab,
// nor in a toast or an error.
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ClinicalProfileForm } from '../components/customers/clinical-profile-form';
import { CustomerProfile } from '../components/customers/customer-profile';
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

beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (...permissions: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(permissions.map((p) => [p, SCOPE])),
});
// A custom role that may read but not write skin/health data.
const reader = meWith('customer.view', 'customer.clinical.view');
const writer = meWith('customer.view', 'customer.clinical.view', 'customer.clinical.note');
const ID = uid(70);
const SKIN = 'Da hỗn hợp, thiếu ẩm nhẹ';
const ALLERGY = 'Dị ứng hải sản vỏ cứng';
const NEW_NOTE = 'Buổi 3: da dịu, giảm đỏ hai má.';
const OLDER_NOTE = 'Ghi chú cũ: tái khám sau 2 tuần.';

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
  primaryBranch: { id: uid(2), name: 'Cơ sở Q1' },
  assignees: [],
  tags: [],
  customFields: {},
  identities: [],
  conversations: [],
  canEdit: false,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
};
const consentEntry = {
  id: uid(80),
  status: 'granted',
  textVersion: 'v3',
  method: 'staff_attested',
  branchId: uid(2),
  recordedBy: { id: uid(4), name: 'Lễ Tân A' },
  recordedAt: '2026-10-05T03:00:00.000Z',
};
const consents = {
  customerId: ID,
  effective: consentEntry,
  currentTextVersion: 'v3',
  history: [consentEntry],
};
const note = (n: number, body: string, createdAt: string) => ({
  id: uid(n),
  customerId: ID,
  kind: 'doctor_note',
  body,
  branchId: uid(2),
  author: { id: uid(5), name: 'BS Lan' },
  createdAt,
});
const clinical = (over: Record<string, unknown> = {}) => ({
  customerId: ID,
  consent: consentEntry,
  profile: {
    id: uid(81),
    customerId: ID,
    version: 2,
    skinCondition: SKIN,
    allergies: null,
    contraindications: null,
    updatedBy: { id: uid(5), name: 'BS Lan' },
    updatedAt: '2026-10-20T02:00:00.000Z',
  },
  mergedProfiles: [],
  notes: [note(83, 'Duy trì phục hồi', '2026-10-21T02:00:00.000Z')],
  notesNextCursor: null,
  photos: [],
  ...over,
});

const PATCHED = { id: uid(81), version: 3, updatedAt: '2026-10-22T00:00:00.000Z' };
const NOTE_WRITTEN = { id: uid(90), createdAt: '2026-10-22T00:00:00.000Z' };

interface Options {
  me?: unknown;
  record?: () => Record<string, unknown>;
  patch?: () => Response;
  addNote?: () => Response;
  /** Checked first: a route answered here (possibly late) overrides the defaults. */
  route?: (c: Call) => Response | Promise<Response> | undefined;
}
function setup(options: Options = {}) {
  return mockApi((c) => {
    const routed = options.route?.(c);
    if (routed !== undefined) return routed;
    if (c.path === '/me') return json(options.me ?? writer);
    if (c.path === `/customers/${ID}`) return json(profile);
    if (c.path === `/customers/${ID}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: [] });
    if (c.path === `/customers/${ID}/consents`) return json(consents);
    if (c.path === `/customers/${ID}/clinical`) return json(options.record?.() ?? clinical());
    if (c.method === 'PATCH' && c.path === `/customers/${ID}/clinical/profile`)
      return options.patch?.() ?? json(PATCHED);
    if (c.method === 'POST' && c.path === `/customers/${ID}/clinical/notes`)
      return options.addNote?.() ?? json(NOTE_WRITTEN, 201);
    if (c.method === 'GET' && c.path === `/customers/${ID}/clinical/notes`)
      return json({
        items: [note(84, OLDER_NOTE, '2026-09-01T02:00:00.000Z')],
        nextCursor: null,
      });
    return undefined;
  });
}
const reads = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/customers/${ID}/clinical`).length;
const openClinical = async () => {
  await userEvent.click(await screen.findByRole('tab', { name: 'Hồ sơ da & sức khỏe' }));
  expect(await screen.findByText(SKIN)).toBeTruthy();
};
const newClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

/** Visible alerts, statuses and toasts never repeat what was typed. */
function expectNoTextInMessages(...texts: string[]) {
  const messages = [...screen.queryAllByRole('alert'), ...screen.queryAllByRole('status')]
    .map((el) => el.textContent ?? '')
    .join('\n');
  for (const text of texts) expect(messages).not.toContain(text);
}

describe('clinical write buttons follow customer.clinical.note', () => {
  it.each([
    ['custom role with customer.view + customer.clinical.view only', reader, false],
    ['with customer.clinical.note', writer, true],
  ] as const)('%s -> buttons shown: %s', async (_name, me, shown) => {
    setup({ me });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    expect(screen.queryByRole('button', { name: 'Sửa đánh giá chuyên môn' }) !== null).toBe(shown);
    expect(screen.queryByRole('button', { name: 'Thêm ghi chú' }) !== null).toBe(shown);
    // Append-only: never an edit or delete control on a note.
    expect(screen.queryByRole('button', { name: /Xóa/ })).toBeNull();
  });
});

describe('editing the clinical profile', () => {
  it('sends the version read and only the changed field, then reads the record again', async () => {
    const calls = setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    expect(reads(calls)).toBe(1);
    await userEvent.click(screen.getByRole('button', { name: 'Sửa đánh giá chuyên môn' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
    const allergies = within(dialog).getByLabelText('Dị ứng');
    expect((within(dialog).getByLabelText('Tình trạng da') as HTMLTextAreaElement).value).toBe(
      SKIN,
    );
    await userEvent.type(allergies, ALLERGY);
    expect(within(dialog).getByText(`${[...ALLERGY].length}/4000`)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.path).toBe(`/customers/${ID}/clinical/profile`);
    expect(patch?.body).toEqual({ version: 2, allergies: ALLERGY });
    await waitFor(() => expect(reads(calls)).toBe(2));
    await waitFor(() => expect(dialog.hasAttribute('open')).toBe(false));
    expect(within(dialog).queryByLabelText('Dị ứng')).toBeNull();
    expectNoTextInMessages(ALLERGY, SKIN);
  });

  it('409 VERSION_CONFLICT: its sentence and "Tải lại" reads the record again', async () => {
    const calls = setup({ patch: () => problem(409, 'VERSION_CONFLICT') });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Sửa đánh giá chuyên môn' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
    await userEvent.type(within(dialog).getByLabelText('Dị ứng'), ALLERGY);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await within(dialog).findByText('Hồ sơ da vừa được người khác sửa.')).toBeTruthy();
    expectNoTextInMessages(ALLERGY, SKIN);
    expect(reads(calls)).toBe(1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Tải lại' }));
    await waitFor(() => expect(reads(calls)).toBe(2));
  });

  it.each([
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền ghi cho khách này.'],
    [404, 'NOT_FOUND', 'Bạn không có quyền ghi cho khách này.'],
  ] as const)('%s %s: its sentence, nothing typed in it', async (status, code, sentence) => {
    setup({ patch: () => problem(status, code) });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Sửa đánh giá chuyên môn' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
    await userEvent.type(within(dialog).getByLabelText('Dị ứng'), ALLERGY);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await within(dialog).findByText(sentence)).toBeTruthy();
    expectNoTextInMessages(ALLERGY, SKIN);
  });
  it('a record read again while the form is open does not move the version sent', async () => {
    const calls = setup();
    const v1 = { ...clinical().profile, version: 1 };
    const v2 = { ...v1, version: 2, skinCondition: 'Người khác vừa sửa' };
    function Harness() {
      const [current, setCurrent] = useState(v1);
      return (
        <>
          <button type="button" onClick={() => setCurrent(v2)}>
            refetched
          </button>
          <ClinicalProfileForm customerId={ID} profile={current} open onOpenChange={() => {}} />
        </>
      );
    }
    renderScreen(<Harness />);
    const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
    await userEvent.click(screen.getByRole('button', { name: 'refetched' }));
    await userEvent.type(within(dialog).getByLabelText('Dị ứng'), ALLERGY);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    // The draft was built from v1: its version goes out (the server answers 409), and nobody's
    // newer skin condition is overwritten with the old one.
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      version: 1,
      allergies: ALLERGY,
    });
  });

  it('"Tải lại" cannot be pressed again while it reads (each read is an audit row)', async () => {
    let late = false;
    const calls = setup({
      patch: () => problem(409, 'VERSION_CONFLICT'),
      route: (c) =>
        late && c.method === 'GET' && c.path === `/customers/${ID}/clinical`
          ? new Promise<Response>((resolve) => setTimeout(() => resolve(json(clinical())), 60))
          : undefined,
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Sửa đánh giá chuyên môn' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
    await userEvent.type(within(dialog).getByLabelText('Dị ứng'), ALLERGY);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    const reload = await within(dialog).findByRole('button', { name: 'Tải lại' });
    late = true;
    await userEvent.click(reload);
    await waitFor(() => expect(reload.getAttribute('aria-disabled')).toBe('true'));
    await userEvent.click(reload);
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(reads(calls)).toBe(2);
  });

  it('the counter counts the trimmed text, as the limit and the server do', async () => {
    setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Sửa đánh giá chuyên môn' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
    await userEvent.type(within(dialog).getByLabelText('Dị ứng'), '  abc  ');
    expect(within(dialog).getByText('3/4000')).toBeTruthy();
  });
});

describe('a write refused with CONSENT_REQUIRED', () => {
  it.each(['profile', 'note'] as const)(
    '%s: the record leaves the screen and the cache, the tab says no consent',
    async (write) => {
      const client = newClient();
      let withdrawn = false;
      const refuse = () => {
        withdrawn = true;
        return problem(409, 'CONSENT_REQUIRED');
      };
      setup({
        patch: refuse,
        addNote: refuse,
        route: (c) => {
          if (!withdrawn || c.method !== 'GET') return undefined;
          if (c.path === `/customers/${ID}/consents`)
            return json({ ...consents, effective: { ...consentEntry, status: 'withdrawn' } });
          if (c.path === `/customers/${ID}/clinical`) return problem(409, 'CONSENT_REQUIRED');
          return undefined;
        },
      });
      renderScreen(<CustomerProfile id={ID} />, client);
      await openClinical();
      if (write === 'profile') {
        await userEvent.click(screen.getByRole('button', { name: 'Sửa đánh giá chuyên môn' }));
        const dialog = await screen.findByRole('dialog', { name: 'Sửa đánh giá chuyên môn' });
        await userEvent.type(within(dialog).getByLabelText('Dị ứng'), ALLERGY);
        await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
      } else {
        await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi chú' }));
        const form = await screen.findByRole('form', { name: 'Thêm ghi chú' });
        await userEvent.type(within(form).getByLabelText('Nội dung'), NEW_NOTE);
        await userEvent.click(within(form).getByRole('button', { name: 'Lưu ghi chú' }));
      }
      expect(
        await screen.findByText(
          'Khách chưa đồng ý xử lý dữ liệu sức khỏe. Vui lòng cập nhật tại thẻ Đồng ý.',
        ),
      ).toBeTruthy();
      expect(screen.queryByText(SKIN)).toBeNull();
      expect(screen.queryByRole('dialog', { name: 'Sửa đánh giá chuyên môn' })).toBeNull();
      expect(screen.queryByRole('form', { name: 'Thêm ghi chú' })).toBeNull();
      const kept = JSON.stringify(
        client
          .getQueryCache()
          .findAll({ queryKey: ['customers', 'clinical'] })
          .map((q) => q.state.data),
      );
      expect(kept).not.toContain('Da hỗn hợp');
    },
  );
});

describe('adding a note without a primary branch', () => {
  it('renders the form', async () => {
    setup({
      route: (c) =>
        c.path === `/customers/${ID}` ? json({ ...profile, primaryBranch: null }) : undefined,
    });
    renderScreen(<CustomerProfile id={ID} />, newClient());
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi chú' }));
    expect(await screen.findByRole('form', { name: 'Thêm ghi chú' })).toBeTruthy();
  });
});

describe('adding a note', () => {
  it("posts kind, body and the user's own branch, clears the field, caches no text", async () => {
    const client = newClient();
    const calls = setup({
      route: (c) =>
        c.path === `/customers/${ID}`
          ? json({ ...profile, primaryBranch: { id: uid(9), name: 'Cơ sở khác' } })
          : undefined,
    });
    renderScreen(<CustomerProfile id={ID} />, client);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi chú' }));
    const form = await screen.findByRole('form', { name: 'Thêm ghi chú' });
    const branch = within(form).getByLabelText('Cơ sở ghi') as HTMLSelectElement;
    expect(branch.value).toBe(uid(2));
    await userEvent.selectOptions(within(form).getByLabelText('Loại ghi chú'), 'session_note');
    const body = within(form).getByLabelText('Nội dung') as HTMLTextAreaElement;
    await userEvent.type(body, NEW_NOTE);
    await userEvent.click(within(form).getByRole('button', { name: 'Lưu ghi chú' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/clinical/notes'))).toBe(
        true,
      ),
    );
    const post = calls.find((c) => c.method === 'POST' && c.path.endsWith('/clinical/notes'));
    expect(post?.body).toEqual({ kind: 'session_note', body: NEW_NOTE, branchId: uid(2) });
    await waitFor(() => expect(body.value).toBe(''));
    await waitFor(() => expect(reads(calls)).toBe(2));
    expect(await screen.findByText('Đã lưu ghi chú.')).toBeTruthy();
    expectNoTextInMessages(NEW_NOTE);

    await userEvent.click(screen.getByRole('tab', { name: 'Tổng quan' }));
    await waitFor(() => expect(screen.queryByText(SKIN)).toBeNull());
    await waitFor(() => {
      expect(client.getQueryCache().findAll({ queryKey: ['customers', 'clinical'] })).toEqual([]);
      const kept = JSON.stringify([
        ...client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
        ...client
          .getMutationCache()
          .getAll()
          .map((m) => [m.state.data, m.state.variables]),
      ]);
      expect(kept).not.toContain(NEW_NOTE);
      expect(kept).not.toContain('Da hỗn hợp');
    });
  });

  it('a failed save keeps the text in the field and says only the sentence', async () => {
    setup({ addNote: () => problem(404, 'NOT_FOUND') });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi chú' }));
    const form = await screen.findByRole('form', { name: 'Thêm ghi chú' });
    const body = within(form).getByLabelText('Nội dung') as HTMLTextAreaElement;
    await userEvent.type(body, NEW_NOTE);
    await userEvent.click(within(form).getByRole('button', { name: 'Lưu ghi chú' }));
    expect(await within(form).findByText('Bạn không có quyền ghi cho khách này.')).toBeTruthy();
    expect(body.value).toBe(NEW_NOTE);
    expectNoTextInMessages(NEW_NOTE);
  });
});

describe('closing the note form', () => {
  it('"Đóng" is locked while the note is being saved (no duplicate append-only note)', async () => {
    setup({
      route: (c) =>
        c.method === 'POST' && c.path === `/customers/${ID}/clinical/notes`
          ? new Promise<Response>((resolve) =>
              setTimeout(() => resolve(json(NOTE_WRITTEN, 201)), 60),
            )
          : undefined,
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi chú' }));
    const form = await screen.findByRole('form', { name: 'Thêm ghi chú' });
    await userEvent.type(within(form).getByLabelText('Nội dung'), NEW_NOTE);
    await userEvent.click(within(form).getByRole('button', { name: 'Lưu ghi chú' }));
    const close = within(form).getByRole('button', { name: 'Đóng' });
    await waitFor(() => expect(close.getAttribute('aria-disabled')).toBe('true'));
    await userEvent.click(close);
    expect(screen.getByRole('form', { name: 'Thêm ghi chú' })).toBe(form);
    expect(await screen.findByText('Đã lưu ghi chú.')).toBeTruthy();
    await userEvent.click(within(form).getByRole('button', { name: 'Đóng' }));
    expect(screen.queryByRole('form', { name: 'Thêm ghi chú' })).toBeNull();
  });
});

describe('older notes', () => {
  it('"Tải thêm" reads the next page once (a reader may too) and appends it', async () => {
    const calls = setup({ me: reader, record: () => clinical({ notesNextCursor: 'cursor-1' }) });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const pages = () => calls.filter((c) => c.path === `/customers/${ID}/clinical/notes`);
    expect(pages()).toHaveLength(0);
    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByText(new RegExp(OLDER_NOTE))).toBeTruthy();
    expect(pages()).toHaveLength(1);
    expect(pages()[0]?.method).toBe('GET');
    expect(pages()[0]?.search).toBe('?cursor=cursor-1');
    expect(screen.getByText(/Duy trì phục hồi/)).toBeTruthy();
    // The last page: no more button, no more line.
    expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
    expect(screen.queryByText('Còn ghi chú cũ hơn chưa hiển thị.')).toBeNull();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(pages()).toHaveLength(1);
  });
});
