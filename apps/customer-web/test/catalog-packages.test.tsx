// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import CatalogPackagePage from '../app/goi-dich-vu/[id]/page';
import { CatalogPackageDetail, CatalogPackageList } from '../components/catalog-packages';
import { PortalQueryProvider, type PublicPackage } from '../lib/portal/public';

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/goi-dich-vu', notFound }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const problemResponse = (code: string, status: number) =>
  jsonResponse(
    { type: 'about:blank', title: 'Error', status, code, instance: '/x', requestId: 't' },
    status,
  );

function pkg(overrides: Partial<PublicPackage> = {}): PublicPackage {
  return {
    id: uid(1),
    name: 'Gói Glow',
    description: 'Chăm da trọn gói.',
    imageUrl: 'https://cdn.example.test/glow.jpg',
    items: [
      { serviceName: 'Facial', sessionsIncluded: 10 },
      { serviceName: 'Massage', sessionsIncluded: 2 },
    ],
    referencePriceVnd: 5000000,
    ...overrides,
  };
}

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  const fn = vi.fn(async (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    urls.push(url);
    return handler(url);
  });
  vi.stubGlobal('fetch', fn);
  return { urls, fn };
}

const renderList = () =>
  render(
    <PortalQueryProvider>
      <CatalogPackageList />
    </PortalQueryProvider>,
  );
const renderDetail = (id = uid(1)) =>
  render(
    <PortalQueryProvider>
      <CatalogPackageDetail id={id} />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  notFound.mockClear();
});

it('list: pending shows the skeleton', () => {
  stubFetch(() => new Promise<Response>(() => undefined));
  renderList();
  expect(screen.getByRole('status', { name: 'Đang tải gói dịch vụ' })).toBeTruthy();
});

it('list: empty shows the empty text', async () => {
  stubFetch(() => jsonResponse({ packages: [] }));
  renderList();
  expect(await screen.findByText('Spa chưa công bố gói dịch vụ nào.')).toBeTruthy();
});

it('list: PORTAL_UNAVAILABLE shows the unavailable notice', async () => {
  stubFetch(() => problemResponse('PORTAL_UNAVAILABLE', 404));
  renderList();
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
  expect(screen.queryByLabelText('Đang tải gói dịch vụ')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.queryByText('Spa chưa công bố gói dịch vụ nào.')).toBeNull();
});

it('list: 429 shows an alert and "Thử lại" refetches', async () => {
  const { fn } = stubFetch(() => problemResponse('RATE_LIMITED', 429));
  renderList();
  expect(await screen.findByRole('alert')).toBeTruthy();
  const before = fn.mock.calls.length;
  fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(fn.mock.calls.length).toBeGreaterThan(before));
});

it('list: a 500 shows the generic alert', async () => {
  stubFetch(() => problemResponse('INTERNAL', 500));
  renderList();
  expect(await screen.findByRole('alert', {}, { timeout: 8000 })).toBeTruthy();
}, 15000);

it('list: a network failure shows an alert', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw new TypeError('network');
    }),
  );
  renderList();
  expect(await screen.findByRole('alert')).toBeTruthy();
});

it('list: cards link to the detail with summary, image or fallback and price only when present', async () => {
  const bare = {
    ...pkg({
      id: uid(2),
      name: 'Gói Mộc',
      imageUrl: null,
      items: [{ serviceName: 'Chăm da', sessionsIncluded: 1 }],
    }),
  };
  delete bare.referencePriceVnd;
  stubFetch(() => jsonResponse({ packages: [pkg(), bare] }));
  const { container } = renderList();

  const glow = await screen.findByRole('link', { name: /Gói Glow/ });
  expect(glow.getAttribute('href')).toBe(`/goi-dich-vu/${uid(1)}`);
  expect(screen.getByText('10 buổi Facial + 2 buổi Massage')).toBeTruthy();
  expect(screen.getByText('1 buổi Chăm da')).toBeTruthy();
  expect(container.querySelector('img')?.getAttribute('src')).toBe(
    'https://cdn.example.test/glow.jpg',
  );
  expect(container.querySelectorAll('img')).toHaveLength(1);
  expect(container.querySelectorAll('.khach-package-fallback')).toHaveLength(1);
  expect(screen.getAllByText(/^Giá tham khảo/)).toHaveLength(1);
});

it('detail: shows items, description, the booking link and no buy or contact action', async () => {
  const { urls } = stubFetch((url) =>
    url.endsWith('/api/portal/public/home') ? jsonResponse({}) : jsonResponse(pkg()),
  );
  renderDetail();

  expect(await screen.findByRole('heading', { level: 1, name: 'Gói Glow' })).toBeTruthy();
  expect(urls.filter((u) => !u.endsWith('/api/portal/public/home'))).toEqual([
    `http://localhost/api/portal/public/packages/${uid(1)}`,
  ]);
  expect(urls).toContain('http://localhost/api/portal/public/home');
  expect(screen.getByText('10 buổi Facial')).toBeTruthy();
  expect(screen.getByText('2 buổi Massage')).toBeTruthy();
  expect(screen.getByText('Chăm da trọn gói.')).toBeTruthy();
  expect(screen.getByText(/^Giá tham khảo/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Đặt lịch' }).getAttribute('href')).toBe('/dat-lich');
  expect(screen.getByRole('link', { name: 'Quay lại danh sách gói' }).getAttribute('href')).toBe(
    '/goi-dich-vu',
  );
  expect(screen.queryByText(/mua|thanh toán/i)).toBeNull();
  expect(screen.queryByRole('button', { name: /Gọi|Zalo/ })).toBeNull();
});

it('detail: no description and no price when absent', async () => {
  const body = pkg({ description: null });
  delete body.referencePriceVnd;
  stubFetch(() => jsonResponse(body));
  const { container } = renderDetail();
  await screen.findByRole('heading', { level: 1, name: 'Gói Glow' });
  expect(container.querySelector('.khach-description')).toBeNull();
  expect(screen.queryByText(/Giá/)).toBeNull();
});

it('detail: NOT_FOUND shows the not-found card', async () => {
  stubFetch(() => problemResponse('NOT_FOUND', 404));
  renderDetail();
  expect(await screen.findByText('Không tìm thấy gói dịch vụ này')).toBeTruthy();
});

it('detail: PORTAL_UNAVAILABLE shows the unavailable notice', async () => {
  stubFetch(() => problemResponse('PORTAL_UNAVAILABLE', 404));
  renderDetail();
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
  expect(screen.queryByLabelText('Đang tải gói dịch vụ')).toBeNull();
  expect(screen.queryByText('Không tìm thấy gói dịch vụ này')).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('detail: a 500 shows the retry alert', async () => {
  stubFetch(() => problemResponse('INTERNAL', 500));
  renderDetail();
  expect(await screen.findByRole('alert', {}, { timeout: 8000 })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
}, 15000);

it('page: a non-UUID id is a 404', async () => {
  await expect(CatalogPackagePage({ params: Promise.resolve({ id: 'x' }) })).rejects.toThrow(
    'NEXT_NOT_FOUND',
  );
  expect(notFound).toHaveBeenCalledOnce();
});

it('page: an upper-case UUID reaches the detail lower-cased', async () => {
  const id = 'AAAAAAAA-BBBB-7CCC-8DDD-EEEEEEEEEEEE';
  const element = await CatalogPackagePage({ params: Promise.resolve({ id }) });
  expect(element.type).toBe(CatalogPackageDetail);
  expect(element.props).toEqual({ id: id.toLowerCase() });
});
