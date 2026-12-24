// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import ServicePage from '../app/dich-vu/[id]/page';
import { ServiceDetail } from '../components/service-detail';
import { clearDraft, loadDraft } from '../lib/return-flow';
import { PortalQueryProvider } from '../lib/portal/public';
import type { paths } from '../lib/api/schema';

type PublicService =
  paths['/portal/public/services/{id}']['get']['responses'][200]['content']['application/json'];

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/dich-vu/x', notFound }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const problemResponse = (code: string, status: number) =>
  jsonResponse(
    { type: 'about:blank', title: 'Error', status, code, instance: '/x', requestId: 't' },
    status,
  );

function serviceFixture(overrides: Partial<PublicService> = {}): PublicService {
  return {
    id: uid(5),
    name: 'Trị nám Melasma',
    category: 'Điều trị sắc tố',
    durationMinutes: 60,
    imageUrl: null,
    referencePriceVnd: 1850000,
    publicDescription: 'Liệu trình laser.\nPhù hợp da nám.',
    branches: [
      { id: uid(1), name: 'Cơ sở Quận 1' },
      { id: uid(2), name: 'Cơ sở Thủ Đức' },
    ],
    ...overrides,
  };
}

function stubFetch(handler: (url: string) => Response | Promise<Response>) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      return handler(url);
    }),
  );
  return urls;
}

const renderDetail = (id = uid(5)) =>
  render(
    <PortalQueryProvider>
      <ServiceDetail id={id} />
    </PortalQueryProvider>,
  );

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  notFound.mockClear();
});

it('page: a non-UUID id is a 404', async () => {
  await expect(ServicePage({ params: Promise.resolve({ id: 'x' }) })).rejects.toThrow(
    'NEXT_NOT_FOUND',
  );
  expect(notFound).toHaveBeenCalledOnce();
});

it('page: an upper-case UUID reaches ServiceDetail lower-cased', async () => {
  const id = 'AAAAAAAA-BBBB-7CCC-8DDD-EEEEEEEEEEEE';
  const element = await ServicePage({ params: Promise.resolve({ id }) });
  expect(element.type).toBe(ServiceDetail);
  expect(element.props).toEqual({ id: id.toLowerCase() });
  expect(notFound).not.toHaveBeenCalled();
});

it('shows the reference price, the description and the branches offering it', async () => {
  const urls = stubFetch((url) =>
    url.endsWith('/api/portal/public/home') ? jsonResponse({}) : jsonResponse(serviceFixture()),
  );
  renderDetail();

  expect(await screen.findByRole('heading', { level: 1, name: 'Trị nám Melasma' })).toBeTruthy();
  expect(urls.filter((u) => !u.endsWith('/api/portal/public/home'))).toEqual([
    `http://localhost/api/portal/public/services/${uid(5)}`,
  ]);
  expect(urls).toContain('http://localhost/api/portal/public/home');
  expect(screen.getByText('Điều trị sắc tố · 60 phút')).toBeTruthy();
  expect(screen.getByText('Giá tham khảo từ 1.850.000 ₫')).toBeTruthy();
  const description = screen.getByText(/Liệu trình laser\./);
  expect(description.className).toContain('khach-description');

  const branches = screen.getByRole('list', { name: 'Có tại' });
  const links = within(branches).getAllByRole('link');
  expect(links.map((link) => link.getAttribute('href'))).toEqual([
    `/co-so/${uid(1)}`,
    `/co-so/${uid(2)}`,
  ]);
  expect(screen.getByRole('link', { name: 'Quay lại' }).getAttribute('href')).toBe('/');

  expect(screen.queryByRole('button', { name: /Đặt lịch/ })).toBeNull();
  expect(screen.getByRole('link', { name: 'Đặt lịch' }).getAttribute('href')).toBe('/dat-lich');
});

it('hides the price, description, category and branches the API does not return', async () => {
  const fixture = serviceFixture({ publicDescription: null, category: null, branches: [] });
  stubFetch(() => jsonResponse({ ...fixture, referencePriceVnd: null }));
  const { container } = renderDetail();

  expect(await screen.findByText('60 phút')).toBeTruthy();
  expect(container.textContent).not.toMatch(/Giá/);
  expect(container.textContent).not.toContain('·');
  expect(container.querySelector('.khach-description')).toBeNull();
  expect(screen.queryByText(/Có tại/)).toBeNull();
});

it.each([
  ['NOT_FOUND', 404, 'Không tìm thấy dịch vụ này'],
  ['PORTAL_UNAVAILABLE', 404, 'App của spa chưa mở.'],
])('answers %s with its notice', async (code, status, text) => {
  stubFetch(() => problemResponse(code, status));
  renderDetail();
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('offers a retry when the network fails', async () => {
  stubFetch(() => Promise.reject(new TypeError('Failed to fetch')));
  renderDetail();
  expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('shows a number-free skeleton while pending', () => {
  stubFetch(() => new Promise<Response>(() => undefined));
  renderDetail();
  expect(screen.getByRole('status').textContent).not.toMatch(/\d/);
});

it('booking CTA: saves the service and the only branch, then links to /dat-lich', async () => {
  clearDraft();
  stubFetch(() =>
    jsonResponse(serviceFixture({ branches: [{ id: uid(1), name: 'Cơ sở Quận 1' }] })),
  );
  renderDetail();
  const link = await screen.findByRole('link', { name: 'Đặt lịch' });
  expect(link.getAttribute('href')).toBe('/dat-lich');
  fireEvent.click(link);
  expect(loadDraft()).toMatchObject({ serviceId: uid(5), branchId: uid(1) });
  clearDraft();
});

it('booking CTA: with several branches saves only the service', async () => {
  clearDraft();
  stubFetch(() => jsonResponse(serviceFixture()));
  renderDetail();
  fireEvent.click(await screen.findByRole('link', { name: 'Đặt lịch' }));
  const draft = loadDraft();
  expect(draft?.serviceId).toBe(uid(5));
  expect(draft?.branchId).toBeUndefined();
  clearDraft();
});

it.each([
  ['NOT_FOUND', 404],
  ['PORTAL_UNAVAILABLE', 404],
  ['BOOM', 500],
])(
  'booking CTA: absent when the service answers %s',
  async (code, status) => {
    stubFetch(() => problemResponse(code, status));
    renderDetail();
    await screen.findByRole(status === 500 ? 'alert' : 'status', {}, { timeout: 8000 });
    expect(screen.queryByRole('link', { name: 'Đặt lịch' })).toBeNull();
  },
  15000,
);

it('shows a cover image before the info card when the service has an image', async () => {
  const imageUrl = 'https://files.example.test/service.jpg';
  clearDraft();
  stubFetch((url) =>
    url.endsWith('/api/portal/public/home')
      ? jsonResponse({})
      : jsonResponse(serviceFixture({ imageUrl })),
  );
  const { container } = renderDetail();

  expect(await screen.findByRole('heading', { level: 1, name: 'Trị nám Melasma' })).toBeTruthy();
  const img = screen.getByRole('img', { name: 'Trị nám Melasma' });
  expect(img.tagName).toBe('IMG');
  expect(img.getAttribute('src')).toBe(imageUrl);
  expect(img.className).toBe('khach-service-cover');
  expect(img.getAttribute('loading')).toBeNull();
  expect(container.querySelectorAll('img')).toHaveLength(1);

  const price = screen.getByText('Giá tham khảo từ 1.850.000 ₫');
  const card = price.closest('section.khach-card')!;
  expect(img.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.getByText(/Liệu trình laser\./)).toBeTruthy();
  const branches = screen.getByRole('list', { name: 'Có tại' });
  expect(within(branches).getAllByRole('link')).toHaveLength(2);

  const cta = screen.getByRole('link', { name: 'Đặt lịch' });
  expect(cta.getAttribute('href')).toBe('/dat-lich');
  fireEvent.click(cta);
  const draft = loadDraft();
  expect(draft?.serviceId).toBe(uid(5));
  expect(draft?.branchId).toBeUndefined();
  clearDraft();
});

it('renders no cover image when the service has no image URL', async () => {
  stubFetch((url) =>
    url.endsWith('/api/portal/public/home')
      ? jsonResponse({})
      : jsonResponse(serviceFixture({ imageUrl: null })),
  );
  const { container } = renderDetail();

  expect(await screen.findByRole('heading', { level: 1, name: 'Trị nám Melasma' })).toBeTruthy();
  expect(screen.queryByRole('img')).toBeNull();
  expect(container.querySelector('img')).toBeNull();
  expect(container.querySelector('.khach-service-cover')).toBeNull();
});

it('replaces a broken cover image with an aria-hidden fallback', async () => {
  const imageUrl = 'https://files.example.test/broken.jpg';
  stubFetch((url) =>
    url.endsWith('/api/portal/public/home')
      ? jsonResponse({})
      : jsonResponse(serviceFixture({ imageUrl })),
  );
  const { container } = renderDetail();

  expect(await screen.findByRole('heading', { level: 1, name: 'Trị nám Melasma' })).toBeTruthy();
  fireEvent.error(screen.getByRole('img', { name: 'Trị nám Melasma' }));
  expect(screen.queryByRole('img')).toBeNull();
  const fallback = container.querySelector('.khach-service-cover.khach-package-fallback');
  expect(fallback).toBeTruthy();
  expect(fallback?.getAttribute('aria-hidden')).toBe('true');
  expect(screen.getByText('Giá tham khảo từ 1.850.000 ₫')).toBeTruthy();
  const cta = screen.getByRole('link', { name: 'Đặt lịch' });
  expect(cta.getAttribute('href')).toBe('/dat-lich');
});
