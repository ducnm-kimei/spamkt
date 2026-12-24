// @vitest-environment jsdom
// S3-18k; US-CUS-09/10; brainstorm §3.13; invariants 2, 7, 8: before/after photos. Metadata only in
// the list (no thumbnail); a signed URL is asked for only on "Xem ảnh" (one audited view each) and
// lives only in the viewer's state; upload goes API slot -> storage -> API confirm; delete asks first.
import { QueryClient } from '@tanstack/react-query';
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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
const reader = meWith('customer.view', 'customer.clinical.view');
const writer = meWith('customer.view', 'customer.clinical.view', 'customer.clinical.note');
const scheduler = meWith(
  'customer.view',
  'customer.clinical.view',
  'customer.clinical.note',
  'appointment.view',
);
const SESSION = uid(60);
const sessionRow = (id: string, status: string) => ({
  id,
  status,
  startsAt: '2026-10-05T03:00:00.000Z',
  endsAt: '2026-10-05T04:00:00.000Z',
  serviceName: 'Trị mụn',
});
const ID = uid(70);
const PHOTO = uid(84);
const SIGNED = 'https://files.test/signed/photo-1?sig=SECRET';
const SLOT = 'https://storage.test/slot';
const UPLOAD_ID = uid(95);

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
const photo = (id: string, kind: string, takenOn: string | null) => ({
  id,
  customerId: ID,
  kind,
  mimeType: 'image/jpeg',
  sizeBytes: 1000,
  takenOn,
  uploadedBy: { id: uid(5), name: 'BS Lan' },
  appointmentId: null,
  visibility: 'internal',
  createdAt: '2026-10-01T02:00:00.000Z',
});
const clinical = {
  customerId: ID,
  consent: consentEntry,
  profile: null,
  mergedProfiles: [],
  notes: [],
  notesNextCursor: null,
  photos: [photo(PHOTO, 'before', '2026-10-01'), photo(uid(85), 'after', null)],
  metrics: [],
};

interface Options {
  me?: unknown;
  url?: () => Response;
  slot?: () => Response;
  confirm?: () => Response;
  storage?: () => Response;
  /** Checked first. */
  route?: (c: Call) => Response | undefined;
  record?: Record<string, unknown>;
  /** What `GET /customers/{id}/appointments` answers (the upload form's session list). */
  sessions?: Record<string, unknown>[];
}
/** The API is scripted by `mockApi`; the storage slot is intercepted before it, so the multipart
 * body is kept as the FormData that was sent. */
function setup(options: Options = {}) {
  const calls = mockApi((c) => {
    const routed = options.route?.(c);
    if (routed !== undefined) return routed;
    if (c.path === '/me') return json(options.me ?? writer);
    if (c.path === `/customers/${ID}`) return json(profile);
    if (c.path === `/customers/${ID}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: [] });
    if (c.path === `/customers/${ID}/consents`) return json(consents);
    if (c.path === `/customers/${ID}/appointments`)
      return json({ items: options.sessions ?? [], nextCursor: null });
    if (c.path === `/customers/${ID}/clinical`) return json(options.record ?? clinical);
    const photos = `/customers/${ID}/clinical/photos`;
    if (c.method === 'POST' && c.path === `${photos}/${PHOTO}/url`)
      return (
        options.url?.() ??
        json({ photoId: PHOTO, url: SIGNED, expiresAt: '2026-10-01T00:05:00.000Z' })
      );
    if (c.method === 'POST' && c.path === `${photos}/uploads`)
      return (
        options.slot?.() ??
        json(
          {
            uploadId: UPLOAD_ID,
            url: SLOT,
            fields: { key: 'k', policy: 'p' },
            expiresAt: '2026-10-01T00:05:00.000Z',
          },
          201,
        )
      );
    if (c.method === 'POST' && c.path === photos)
      return options.confirm?.() ?? json(photo(uid(96), 'before', null), 201);
    return undefined;
  });
  const storage: { form: FormData; init: RequestInit | undefined }[] = [];
  const order: string[] = [];
  const inner = globalThis.fetch;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof input === 'string' && input === SLOT) {
        order.push('storage');
        storage.push({ form: init?.body as FormData, init });
        return options.storage?.() ?? new Response(null, { status: 204 });
      }
      const result = await inner(input, init);
      const href = input instanceof Request ? input.url : String(input);
      const path = new URL(href).pathname.replace('/api', '');
      if (path.endsWith('/photos/uploads')) order.push('uploads');
      else if (path.endsWith('/clinical/photos')) order.push('confirm');
      return result;
    }),
  );
  return { calls, storage, order };
}
const reads = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/customers/${ID}/clinical`).length;
const urlCalls = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/url'));
const openClinical = async () => {
  await userEvent.click(await screen.findByRole('tab', { name: 'Hồ sơ da & sức khỏe' }));
  expect(await screen.findByText('Ảnh trước / sau')).toBeTruthy();
};
const picture = (type = 'image/jpeg') => new File([new Uint8Array(8)], 'secret-name.jpg', { type });
const choose = (file: File) =>
  fireEvent.change(screen.getByLabelText('Chọn ảnh'), { target: { files: [file] } });

describe('viewing a photo', () => {
  it('lists metadata only, asks for a URL only on "Xem ảnh", keeps it only in the viewer', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { calls } = setup();
    renderScreen(<CustomerProfile id={ID} />, client);
    await openClinical();
    expect(screen.getByText('Trước')).toBeTruthy();
    expect(screen.getByText('Sau')).toBeTruthy();
    expect(screen.getByText(/01\/10\/2026/)).toBeTruthy();
    expect(screen.getByText(/Chưa rõ ngày/)).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
    expect(urlCalls(calls)).toHaveLength(0);

    await userEvent.click(screen.getAllByRole('button', { name: /^Xem ảnh/ })[0]!);
    const img = await screen.findByRole('img', { name: 'Ảnh Trước · 01/10/2026' });
    expect(urlCalls(calls)).toHaveLength(1);
    expect(urlCalls(calls)[0]?.method).toBe('POST');
    expect(img.getAttribute('src')).toBe(SIGNED);
    expect(img.getAttribute('referrerpolicy')).toBe('no-referrer');

    const viewer = screen.getByRole('dialog', { name: 'Ảnh Trước · 01/10/2026' });
    await userEvent.click(within(viewer).getByRole('button', { name: 'Đóng' }));
    await waitFor(() => expect(screen.queryByRole('img')).toBeNull());
    expect(document.body.innerHTML).not.toContain('SECRET');

    await userEvent.click(screen.getByRole('tab', { name: 'Tổng quan' }));
    await waitFor(() => expect(screen.queryByText('Ảnh trước / sau')).toBeNull());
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
    expect(kept).not.toContain('SECRET');
    expect(kept).not.toContain('files.test');
  });

  it('a picture that does not load: the sentence, and "Thử lại" asks for a new URL', async () => {
    const { calls } = setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getAllByRole('button', { name: /^Xem ảnh/ })[0]!);
    fireEvent.error(await screen.findByRole('img'));
    expect(
      await screen.findByText('Không hiển thị được ảnh này (ảnh HEIC hoặc đường dẫn đã hết hạn).'),
    ).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await waitFor(() => expect(urlCalls(calls)).toHaveLength(2));
    expect(await screen.findByRole('img')).toBeTruthy();
  });

  it('a failed URL request says so without the URL', async () => {
    setup({ url: () => problem(500, 'INTERNAL') });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getAllByRole('button', { name: /^Xem ảnh/ })[0]!);
    expect(await screen.findByText('Không mở được ảnh. Hãy thử lại.')).toBeTruthy();
    expect(screen.queryByRole('img')).toBeNull();
  });
});

describe('photo buttons follow customer.clinical.note', () => {
  it.each([
    ['reader', reader, false],
    ['writer', writer, true],
  ] as const)('%s -> upload and delete shown: %s', async (_name, me, shown) => {
    setup({ me });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    expect(screen.getAllByRole('button', { name: /^Xem ảnh/ })).toHaveLength(2);
    expect(screen.queryByRole('button', { name: 'Tải ảnh' }) !== null).toBe(shown);
    expect(screen.queryAllByRole('button', { name: /^Xóa ảnh/ }).length > 0).toBe(shown);
  });
});

describe('uploading a photo', () => {
  const upload = async () => {
    await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
    choose(picture());
    await userEvent.click(screen.getByRole('button', { name: 'Tải lên' }));
  };

  it('slot -> storage (fields first, file last) -> confirm, then reads the record again', async () => {
    const { calls, storage, order } = setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    expect(reads(calls)).toBe(1);
    await upload();
    await waitFor(() => expect(order).toEqual(['uploads', 'storage', 'confirm']));
    const slot = calls.find((c) => c.path.endsWith('/photos/uploads'));
    expect(slot?.body).toEqual({ contentType: 'image/jpeg' });
    const sent = storage[0]!;
    expect(sent.init?.method).toBe('POST');
    expect(sent.init?.referrerPolicy).toBe('no-referrer');
    expect([...sent.form.keys()]).toEqual(['key', 'policy', 'file']);
    const confirm = calls.find((c) => c.method === 'POST' && c.path.endsWith('/clinical/photos'));
    expect(confirm?.body).toMatchObject({ uploadId: UPLOAD_ID, kind: 'before' });
    await waitFor(() => expect(reads(calls)).toBe(2));
  });

  it('with a session picked the confirm carries its appointmentId; without one, null', async () => {
    const { calls } = setup({
      me: scheduler,
      sessions: [sessionRow(SESSION, 'completed'), sessionRow(uid(61), 'pending')],
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
    const select = await screen.findByLabelText('Buổi làm (không bắt buộc)');
    // Only a session already started is offered: the pending one is not.
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2));
    await userEvent.selectOptions(select, SESSION);
    choose(picture());
    await userEvent.click(screen.getByRole('button', { name: 'Tải lên' }));
    const confirm = () =>
      calls.filter((c) => c.method === 'POST' && c.path.endsWith('/clinical/photos'));
    await waitFor(() => expect(confirm()).toHaveLength(1));
    expect(confirm()[0]?.body).toMatchObject({ appointmentId: SESSION });
  });

  it('with no session picked the confirm sends appointmentId null', async () => {
    const { calls } = setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await upload();
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/clinical/photos'))).toBe(
        true,
      ),
    );
    const confirm = calls.find((c) => c.method === 'POST' && c.path.endsWith('/clinical/photos'));
    expect(confirm?.body).toMatchObject({ appointmentId: null });
  });

  it('follows the cursor: a started session on a later page is offered too', async () => {
    const { calls } = setup({
      me: scheduler,
      route: (c) => {
        if (c.path !== `/customers/${ID}/appointments`) return undefined;
        return new URLSearchParams(c.search).get('cursor') === 'p2'
          ? json({ items: [sessionRow(SESSION, 'completed')], nextCursor: null })
          : json({ items: [sessionRow(uid(61), 'pending')], nextCursor: 'p2' });
      },
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
    const select = await screen.findByLabelText('Buổi làm (không bắt buộc)');
    await waitFor(() => expect(within(select).getAllByRole('option')).toHaveLength(2));
    expect(calls.filter((c) => c.path === `/customers/${ID}/appointments`).length).toBeGreaterThan(
      1,
    );
  });

  it('an unreadable session list leaves the select empty and the upload still works', async () => {
    const { calls } = setup({
      me: scheduler,
      route: (c) =>
        c.path === `/customers/${ID}/appointments` ? problem(403, 'PERMISSION_DENIED') : undefined,
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
    const select = await screen.findByLabelText('Buổi làm (không bắt buộc)');
    expect(within(select).getAllByRole('option')).toHaveLength(1);
    choose(picture());
    await userEvent.click(screen.getByRole('button', { name: 'Tải lên' }));
    await waitFor(() =>
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/clinical/photos'))).toBe(
        true,
      ),
    );
  });

  it('a photo tied to a session shows a badge; one without shows none', async () => {
    setup({
      record: {
        ...clinical,
        photos: [
          { ...photo(PHOTO, 'before', '2026-10-01'), appointmentId: SESSION },
          photo(uid(85), 'after', null),
        ],
      },
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    expect(screen.getAllByText('Gắn buổi làm')).toHaveLength(1);
  });

  it('a file of the wrong type or size: its sentence, no API call', async () => {
    const { calls } = setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
    choose(picture('image/gif'));
    expect(await screen.findByText('Chỉ nhận ảnh JPEG, PNG hoặc HEIC.')).toBeTruthy();
    const big = picture();
    Object.defineProperty(big, 'size', { value: 15_728_641 });
    choose(big);
    expect(await screen.findByText('Ảnh tối đa 15 MB.')).toBeTruthy();
    expect(calls.some((c) => c.path.includes('/photos'))).toBe(false);
  });

  it.each([
    ['limit', { slot: () => problem(409, 'PHOTO_LIMIT_REACHED') }, 'Mỗi khách tối đa 50 ảnh.'],
    ['invalid', { confirm: () => problem(415, 'PHOTO_INVALID') }, 'Tệp không phải ảnh hợp lệ.'],
    [
      'not uploaded',
      { confirm: () => problem(409, 'PHOTO_NOT_UPLOADED') },
      'Tải ảnh không thành công. Thử lại.',
    ],
    [
      'storage refused',
      { storage: () => new Response(null, { status: 403 }) },
      'Tải ảnh không thành công. Thử lại.',
    ],
  ] as const)('%s: its own sentence, without the file name', async (_name, options, sentence) => {
    const { calls } = setup(options);
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await upload();
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(document.body.textContent).not.toContain('secret-name');
    if (_name === 'storage refused')
      expect(calls.some((c) => c.method === 'POST' && c.path.endsWith('/clinical/photos'))).toBe(
        false,
      );
  });
});

describe('deleting a photo', () => {
  it('asks first, then DELETE and reads the record again', async () => {
    const { calls } = setup();
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getAllByRole('button', { name: /^Xóa ảnh/ })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Xóa ảnh này?' });
    expect(within(dialog).getByText('Không hoàn tác được.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xóa ảnh' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe(
      `/customers/${ID}/clinical/photos/${PHOTO}`,
    );
    await waitFor(() => expect(reads(calls)).toBe(2));
  });
});

const NO_CONSENT = 'Khách chưa đồng ý xử lý dữ liệu sức khỏe. Vui lòng cập nhật tại thẻ Đồng ý.';
const notePages = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/customers/${ID}/clinical/notes`).length;

describe('a photo write reads only the record again', () => {
  it('older note pages already open are not read (and audited) again', async () => {
    const { calls } = setup({
      record: { ...clinical, notesNextCursor: 'c1' },
      route: (c) =>
        c.method === 'GET' && c.path === `/customers/${ID}/clinical/notes`
          ? json({ items: [], nextCursor: null })
          : undefined,
    });
    renderScreen(<CustomerProfile id={ID} />);
    await openClinical();
    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    await waitFor(() => expect(notePages(calls)).toBe(1));
    await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
    choose(picture());
    await userEvent.click(screen.getByRole('button', { name: 'Tải lên' }));
    await waitFor(() => expect(reads(calls)).toBe(2));
    await userEvent.click(screen.getAllByRole('button', { name: /^Xóa ảnh/ })[0]!);
    const dialog = await screen.findByRole('dialog', { name: 'Xóa ảnh này?' });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Xóa ảnh' }));
    await waitFor(() => expect(reads(calls)).toBe(3));
    expect(notePages(calls)).toBe(1);
  });
});

describe('a photo call refused with CONSENT_REQUIRED', () => {
  it.each(['upload', 'delete', 'view'] as const)(
    '%s: the tab says no consent, nothing of the record stays',
    async (action) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      let withdrawn = false;
      const refuse = () => {
        withdrawn = true;
        return problem(409, 'CONSENT_REQUIRED');
      };
      const { calls } = setup({
        slot: refuse,
        url: refuse,
        route: (c) => {
          if (c.method === 'DELETE') return refuse();
          if (!withdrawn || c.method !== 'GET') return undefined;
          if (c.path === `/customers/${ID}/consents`)
            return json({ ...consents, effective: { ...consentEntry, status: 'withdrawn' } });
          if (c.path === `/customers/${ID}/clinical`) return problem(409, 'CONSENT_REQUIRED');
          return undefined;
        },
      });
      renderScreen(<CustomerProfile id={ID} />, client);
      await openClinical();
      const consentReads = () =>
        calls.filter((c) => c.method === 'GET' && c.path === `/customers/${ID}/consents`).length;
      const before = consentReads();
      if (action === 'upload') {
        await userEvent.click(screen.getByRole('button', { name: 'Tải ảnh' }));
        choose(picture());
        await userEvent.click(screen.getByRole('button', { name: 'Tải lên' }));
      } else if (action === 'delete') {
        await userEvent.click(screen.getAllByRole('button', { name: /^Xóa ảnh/ })[0]!);
        const dialog = await screen.findByRole('dialog', { name: 'Xóa ảnh này?' });
        await userEvent.click(within(dialog).getByRole('button', { name: 'Xóa ảnh' }));
      } else {
        await userEvent.click(screen.getAllByRole('button', { name: /^Xem ảnh/ })[0]!);
      }
      expect(await screen.findByText(NO_CONSENT)).toBeTruthy();
      expect(screen.queryByRole('img')).toBeNull();
      expect(screen.queryAllByRole('button', { name: /^Xem ảnh/ })).toHaveLength(0);
      expect(screen.queryByText('Ảnh trước / sau')).toBeNull();
      // The tab's own query observer may keep an empty entry that failed with the same 409; what
      // must not stay is any data, or any signed URL, anywhere in the cache.
      const left = client.getQueryCache().findAll({ queryKey: ['customers', 'clinical'] });
      expect(left.filter((q) => q.state.data !== undefined)).toEqual([]);
      const kept = JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((q) => q.state.data),
      );
      expect(kept).not.toContain('SECRET');
      expect(kept).not.toContain('files.test');
      expect(consentReads()).toBeGreaterThan(before);
    },
  );
});
