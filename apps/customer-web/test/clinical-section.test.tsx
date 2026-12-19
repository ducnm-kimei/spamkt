// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ClinicalSection } from '../components/clinical-section';
import { clinicalViewKey } from '../lib/portal/clinical';
import { PortalQueryProvider, createPortalQueryClient } from '../lib/portal/public';

vi.mock('next/navigation', () => ({
  usePathname: () => '/lieu-trinh/x',
  useRouter: () => ({ replace: vi.fn() }),
}));

const ID = '00000000-0000-7000-8000-000000000001';
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const problem = (code: string, status: number) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);

const consents = (over: Record<string, unknown> = {}) => ({
  portalClinicalView: null,
  clinicalDataGranted: true,
  clinicalViewAllowed: true,
  currentTextVersion: 'system-v1',
  ...over,
});
const full = () => ({
  packageId: ID,
  profile: {
    skinCondition: 'Da khô',
    allergies: null,
    contraindications: 'Phụ nữ mang thai',
    updatedAt: '2026-12-01T03:00:00Z',
  },
  sessions: [
    {
      appointmentId: 'a1',
      startsAt: '2026-12-16T03:00:00Z',
      metrics: { skinScore: 72, pigmentLevel: 'medium' },
      notes: [
        {
          id: 'n1',
          kind: 'doctor_note',
          body: 'Da phục hồi tốt',
          createdAt: '2026-12-16T05:00:00Z',
        },
      ],
      photos: [
        {
          id: 'ph1',
          kind: 'before',
          takenOn: '2026-12-16',
          createdAt: '2026-12-16T04:00:00Z',
          url: 'https://files.example/ph1?sig=abc',
          expiresAt: '2099-01-01T00:00:00Z',
        },
      ],
    },
  ],
});

let paths: string[];
let consentsRes: () => Response;
let clinicalRes: () => Response;
const count = (suffix: string) => paths.filter((p) => p.endsWith(suffix)).length;

beforeEach(() => {
  paths = [];
  consentsRes = () => json(consents());
  clinicalRes = () => json(full());
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL((input as Request).url).pathname.replace(/^\/api/, '');
      paths.push(path);
      if (path === '/portal/public/home') return json({});
      if (path === '/portal/me') {
        return json({
          account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' },
          customer: null,
        });
      }
      if (path === '/portal/me/consents') return consentsRes();
      if (path === `/portal/me/packages/${ID}/clinical`) return clinicalRes();
      return problem('NOT_FOUND', 404);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const mount = () =>
  render(
    <PortalQueryProvider>
      <ClinicalSection packageId={ID} />
    </PortalQueryProvider>,
  );
const clinicalCalls = () => paths.filter((p) => p.includes('/clinical')).length;

it('keeps the section locked and calls nothing when the customer has not agreed', async () => {
  consentsRes = () => json(consents({ clinicalViewAllowed: false }));
  const { container } = mount();
  expect(await screen.findByText(/Dữ liệu da đang khóa/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Xem ảnh và chỉ số da' }).getAttribute('href')).toBe(
    `/dong-y?goi=${ID}`,
  );
  expect(clinicalCalls()).toBe(0);
  expect(container.querySelector('img')).toBeNull();
});

it('calls nothing while consents are loading', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise(() => {})),
  );
  const { container } = mount();
  expect(screen.getByRole('status', { name: 'Đang tải dữ liệu da' })).toBeTruthy();
  expect(clinicalCalls()).toBe(0);
  expect(container.querySelector('img')).toBeNull();
});

it('asks for the spa when the spa has no clinical consent', async () => {
  consentsRes = () => json(consents({ clinicalDataGranted: false }));
  mount();
  expect(await screen.findByText(/Cần spa hỗ trợ/)).toBeTruthy();
  expect(clinicalCalls()).toBe(0);
});

it('stays locked after withdrawal', async () => {
  consentsRes = () =>
    json(consents({ portalClinicalView: { status: 'withdrawn' }, clinicalViewAllowed: false }));
  mount();
  expect(await screen.findByText(/Dữ liệu da đang khóa/)).toBeTruthy();
  expect(clinicalCalls()).toBe(0);
});

it('shows profile, metrics, notes and the photo with exactly one clinical request', async () => {
  const { container } = mount();
  expect(await screen.findByText('Điểm da: 72/100')).toBeTruthy();
  expect(screen.getByText('Sắc tố: trung bình')).toBeTruthy();
  expect(screen.getByText('Da khô')).toBeTruthy();
  expect(screen.getByText('Da phục hồi tốt')).toBeTruthy();
  const img = container.querySelector('img');
  expect(img?.getAttribute('src')).toBe('https://files.example/ph1?sig=abc');
  expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer');
  expect(clinicalCalls()).toBe(1);
});

it('shows the empty state with no profile and no sessions', async () => {
  clinicalRes = () => json({ packageId: ID, profile: null, sessions: [] });
  mount();
  expect(await screen.findByText('Spa chưa chia sẻ dữ liệu da nào cho bạn.')).toBeTruthy();
});

it('omits the score line without metrics and labels the photo by its creation day', async () => {
  const body = full();
  body.sessions[0]!.metrics = null as never;
  body.sessions[0]!.photos[0]!.takenOn = null as never;
  clinicalRes = () => json(body);
  const { container } = mount();
  await screen.findByText('Da phục hồi tốt');
  expect(screen.queryByText(/Điểm da/)).toBeNull();
  expect(container.querySelector('img')?.getAttribute('alt')).toMatch(/^Ảnh trước buổi ngày /);
});

it('locks and refetches consents once on 403 CONSENT_REQUIRED', async () => {
  clinicalRes = () => problem('CONSENT_REQUIRED', 403);
  mount();
  await waitFor(() => expect(count('/consents')).toBe(2));
  expect(await screen.findByText(/Dữ liệu da đang khóa/)).toBeTruthy();
  await new Promise((r) => setTimeout(r, 50));
  expect(count('/consents')).toBeLessThanOrEqual(2);
  expect(clinicalCalls()).toBe(1);
});

it('shows not found on 404, an alert with retry on another failure', async () => {
  clinicalRes = () => problem('NOT_FOUND', 404);
  mount();
  expect(await screen.findByText('Không tìm thấy liệu trình này')).toBeTruthy();
  cleanup();
  clinicalRes = () => problem('INTERNAL', 400);
  mount();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('drops the cached view on unmount', async () => {
  const qc = createPortalQueryClient();
  const view = render(
    <QueryClientProvider client={qc}>
      <ClinicalSection packageId={ID} />
    </QueryClientProvider>,
  );
  await screen.findByText('Điểm da: 72/100');
  expect(qc.getQueryData(clinicalViewKey(ID))).toBeDefined();
  view.unmount();
  await waitFor(() => expect(qc.getQueryData(clinicalViewKey(ID))).toBeUndefined());
});

it('hides the data when the tab is hidden and fetches again only on reveal', async () => {
  const { container } = mount();
  await screen.findByText('Điểm da: 72/100');
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' });
  fireEvent(document, new Event('visibilitychange'));
  expect(await screen.findByText('Dữ liệu da đã được ẩn khi bạn rời màn hình.')).toBeTruthy();
  expect(container.querySelector('img')).toBeNull();
  expect(clinicalCalls()).toBe(1);
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
  fireEvent.click(screen.getByRole('button', { name: 'Xem lại' }));
  await waitFor(() => expect(container.querySelector('img')).not.toBeNull());
  expect(clinicalCalls()).toBe(2);
});

it('never writes browser storage', async () => {
  const set = vi.spyOn(Storage.prototype, 'setItem');
  mount();
  await screen.findByText('Điểm da: 72/100');
  expect(set).not.toHaveBeenCalled();
});
