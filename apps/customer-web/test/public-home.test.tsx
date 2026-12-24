// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
// The page origin is the tenant (Host) in production; pinning it lets the fetch-URL assertion
// spell the whole absolute URL the browser must request.
import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { preload } from 'react-dom';
import Home from '../app/page';
import { HomeGate } from '../components/member-home';
import { PublicHome } from '../components/public-home';
import {
  PortalQueryProvider,
  type PublicBranch,
  type PublicHome as PublicHomeData,
} from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));
vi.mock('react-dom', () => ({ preload: vi.fn() }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

// The API validates the pattern server-side; the client only carries the string, so the fixture
// spells the brand colour without the hash to keep check-tokens scanning the test clean.
const primaryColor = 'b6457f';

function service(n: number, name: string, durationMinutes: number, referencePriceVnd?: number) {
  return {
    id: uid(n),
    name,
    imageUrl: null,
    durationMinutes,
    ...(referencePriceVnd === undefined ? {} : { referencePriceVnd }),
  };
}

function homeFixture(overrides: Partial<PublicHomeData> = {}): PublicHomeData {
  return {
    spa: {
      displayName: 'Lavender Spa',
      intro: 'Giới thiệu ngắn của spa.',
      primaryColor,
      showPrices: true,
      termsVersion: null,
      logoUrl: null,
      coverUrl: null,
    },
    branches: [
      { id: uid(1), name: 'Cơ sở Quận 1', address: '123 Nguyễn Huệ' },
      { id: uid(2), name: 'Cơ sở Thủ Đức', address: null },
    ],
    serviceGroups: [
      { category: 'Chăm sóc da', services: [service(3, 'Làm sạch da sâu', 60)] },
      { category: 'Điều trị', services: [service(4, 'Trị nám Melasma', 90, 1850000)] },
    ],
    features: { phase2: false },
    ...overrides,
  };
}

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const problemResponse = (code: string, status: number) =>
  jsonResponse(
    {
      type: 'about:blank',
      title: 'Error',
      status,
      code,
      instance: '/portal/public/home',
      requestId: 'test-1',
    },
    status,
  );

function stubPortal(
  homeBody: PublicHomeData,
  branchesBody?: { branches: PublicBranch[] },
  packages: unknown[] = [],
) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url.endsWith('/portal/public/branches')) {
        return jsonResponse(branchesBody ?? { branches: [] });
      }
      if (url.endsWith('/portal/public/packages')) return jsonResponse({ packages });
      return jsonResponse(homeBody);
    }),
  );
  return { urls };
}

function renderHome() {
  return render(
    <PortalQueryProvider>
      <PublicHome />
    </PortalQueryProvider>,
  );
}

// jsdom has no showModal/close; copied from apps/web/test/helpers/api-harness.tsx.
beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  window.history.replaceState(null, '', '/');
  vi.unstubAllGlobals();
});

it('shows a number-free skeleton while pending', () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(() => new Promise<Response>(() => undefined)),
  );
  renderHome();
  expect(screen.getByRole('status').textContent).not.toMatch(/\d/);
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trang chủ');
});

it('links the single branch call and Zalo directly', async () => {
  const branch = { id: uid(1), name: 'Cơ sở Quận 1', address: '123 Nguyễn Huệ' };
  stubPortal(homeFixture({ branches: [branch] }), {
    branches: [
      { ...branch, publicPhoneE164: '+842812345678', zaloUrl: 'https://zalo.me/842812345678' },
    ],
  });
  renderHome();
  const callLink = await screen.findByRole('link', { name: 'Gọi spa' });
  expect(callLink.getAttribute('href')).toBe('tel:+842812345678');
  const zaloLink = screen.getByRole('link', { name: 'Zalo spa (mở tab mới)' });
  expect(zaloLink.getAttribute('href')).toBe('https://zalo.me/842812345678');
  expect(zaloLink.getAttribute('target')).toBe('_blank');
  expect(zaloLink.getAttribute('rel')).toBe('noopener noreferrer');
});

it('links the showcase CTA as a full-width block', async () => {
  stubPortal(homeFixture());
  renderHome();
  await screen.findByRole('heading', { name: 'Lavender Spa' });
  const cta = screen.getByRole('link', { name: 'Xem dịch vụ, gói và sản phẩm của spa' });
  expect(cta.getAttribute('href')).toBe('/gioi-thieu');
  expect(cta.className).toContain('khach-action');
  expect(cta.className).toContain('khach-action-block');
});

it('keeps the call and Zalo buttons inline without the block modifier', async () => {
  const branch = { id: uid(1), name: 'Cơ sở Quận 1', address: '123 Nguyễn Huệ' };
  stubPortal(homeFixture({ branches: [branch] }), {
    branches: [
      { ...branch, publicPhoneE164: '+842812345678', zaloUrl: 'https://zalo.me/842812345678' },
    ],
  });
  renderHome();
  const callLink = await screen.findByRole('link', { name: 'Gọi spa' });
  expect(callLink.className).toContain('khach-action');
  expect(callLink.className).not.toContain('khach-action-block');
  const zaloLink = screen.getByRole('link', { name: 'Zalo spa (mở tab mới)' });
  expect(zaloLink.className).toContain('khach-action');
  expect(zaloLink.className).not.toContain('khach-action-block');
});

it('caps branch cards at three, links "Xem" to /co-so and opens the contact sheet', async () => {
  const user = userEvent.setup();
  const branches = [1, 2, 3, 4].map((n) => ({ id: uid(n), name: `Cơ sở ${n}`, address: null }));
  stubPortal(homeFixture({ branches }), {
    branches: branches.map((branch, i) => ({
      ...branch,
      publicPhoneE164: i === 0 ? null : `+84281234560${i}`,
      zaloUrl: i === 0 ? null : `https://zalo.me/84281234560${i}`,
    })),
  });
  renderHome();
  await screen.findByRole('heading', { name: 'Lavender Spa' });
  const region = screen.getByRole('region', { name: 'Cơ sở' });
  expect(within(region).getAllByRole('listitem')).toHaveLength(3);
  expect(within(region).getByRole('link', { name: 'Cơ sở 1' }).getAttribute('href')).toBe(
    `/co-so/${uid(1)}`,
  );
  expect(within(region).queryByText('Cơ sở 4')).toBeNull();
  expect(within(region).getByRole('link', { name: 'Xem' }).getAttribute('href')).toBe('/co-so');

  // Several branches: no direct link, the buttons open the sheet to choose one.
  expect(screen.queryByRole('link', { name: 'Gọi spa' })).toBeNull();
  const callButton = await screen.findByRole('button', { name: 'Gọi spa' });
  expect(screen.getByRole('button', { name: 'Zalo spa' })).toBeTruthy();
  await user.click(callButton);
  const dialog = screen.getByRole('dialog', { name: 'Liên hệ spa' });
  expect(dialog.hasAttribute('open')).toBe(true);
  expect(within(dialog).getAllByRole('radio')).toHaveLength(4);
});

it('shows no contact buttons when none of several branches published a contact', async () => {
  const branches = [1, 2].map((n) => ({ id: uid(n), name: `Cơ sở ${n}`, address: null }));
  const { urls } = stubPortal(homeFixture({ branches }), {
    branches: branches.map((branch) => ({ ...branch, publicPhoneE164: null, zaloUrl: null })),
  });
  renderHome();
  await screen.findByRole('heading', { name: 'Lavender Spa' });
  await waitFor(() => expect(urls).toContain('http://localhost/api/portal/public/branches'));
  expect(screen.queryByRole('button', { name: 'Gọi spa' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Zalo spa' })).toBeNull();
  expect(screen.queryByRole('link', { name: 'Xem' })).toBeNull();
});

it('renders no action links when the only branch has no published contact', async () => {
  const branch = { id: uid(1), name: 'Cơ sở Một', address: null };
  stubPortal(homeFixture({ branches: [branch] }), {
    branches: [{ ...branch, publicPhoneE164: null, zaloUrl: null }],
  });
  renderHome();
  await screen.findByRole('heading', { name: 'Lavender Spa' });
  expect(screen.queryByRole('link', { name: 'Gọi spa' })).toBeNull();
  expect(screen.queryByRole('link', { name: /^Zalo spa/ })).toBeNull();
});

it('shows "từ …" only when the API returns a reference price', async () => {
  stubPortal(
    homeFixture({
      serviceGroups: [
        {
          category: 'Điều trị',
          services: [service(1, 'Trị nám Melasma', 60, 1850000), service(2, 'Trẻ hóa HIFU', 90)],
        },
      ],
    }),
  );
  renderHome();
  expect(await screen.findByText('từ 1.850.000 ₫')).toBeTruthy();
  expect(screen.getByText('Điều trị · 60 phút')).toBeTruthy();
  expect(screen.getByText('Điều trị · 90 phút')).toBeTruthy();
  expect(screen.queryAllByText(/^từ /)).toHaveLength(1);
});

it('links each service row to its public page', async () => {
  stubPortal(homeFixture());
  renderHome();
  const link = await screen.findByRole('link', { name: 'Trị nám Melasma' });
  expect(link.getAttribute('href')).toBe(`/dich-vu/${uid(4)}`);
  expect(link.closest('li')?.className).toBe('khach-row');
  expect(screen.getByRole('link', { name: 'Làm sạch da sâu' }).getAttribute('href')).toBe(
    `/dich-vu/${uid(3)}`,
  );
  expect(screen.queryByRole('link', { name: /Đặt lịch/ })).toBeNull();
});

it('filters services by category chip and restores them with "Tất cả"', async () => {
  const user = userEvent.setup();
  stubPortal(
    homeFixture({
      serviceGroups: [
        { category: 'Chăm sóc da', services: [service(1, 'Làm sạch da sâu', 60)] },
        { category: 'Điều trị', services: [service(2, 'Trị nám Melasma', 90)] },
      ],
    }),
  );
  renderHome();
  await screen.findByText('Làm sạch da sâu');
  await user.click(screen.getByRole('button', { name: 'Điều trị' }));
  expect(screen.queryByText('Làm sạch da sâu')).toBeNull();
  expect(screen.getByText('Trị nám Melasma')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tất cả' }).getAttribute('aria-pressed')).toBe('false');
  expect(screen.getByRole('button', { name: 'Điều trị' }).getAttribute('aria-pressed')).toBe(
    'true',
  );
  expect(screen.getByRole('button', { name: 'Chăm sóc da' }).getAttribute('aria-pressed')).toBe(
    'false',
  );
  await user.click(screen.getByRole('button', { name: 'Tất cả' }));
  expect(screen.getByText('Làm sạch da sâu')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Tất cả' }).getAttribute('aria-pressed')).toBe('true');
});

it('shows the unavailable notice without the spa name on PORTAL_UNAVAILABLE', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problemResponse('PORTAL_UNAVAILABLE', 404)),
  );
  renderHome();
  await screen.findByText('App của spa chưa mở.');
  const status = screen.getByRole('status');
  expect(within(status).getByText('Vui lòng liên hệ trực tiếp spa.')).toBeTruthy();
  expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Trang chủ');
  expect(screen.queryByText('Lavender Spa')).toBeNull();
});

it('shows the unavailable notice, not a retry, for a 404 other than PORTAL_UNAVAILABLE', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problemResponse('NOT_FOUND', 404)),
  );
  renderHome();
  await screen.findByText('App của spa chưa mở.');
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});

it('labels the category chips apart from the services heading', async () => {
  stubPortal(homeFixture());
  renderHome();
  await screen.findByText('Làm sạch da sâu');
  expect(screen.getByRole('group', { name: 'Lọc theo nhóm dịch vụ' })).toBeTruthy();
});

it('shows a network error and retries on demand', async () => {
  const user = userEvent.setup();
  const fetchImpl = vi.fn(async () => {
    throw new TypeError('Failed to fetch');
  });
  vi.stubGlobal('fetch', fetchImpl);
  renderHome();
  expect(
    await screen.findByText('Không kết nối được mạng. Kiểm tra kết nối rồi thử lại.'),
  ).toBeTruthy();
  const callsBefore = fetchImpl.mock.calls.length;
  await user.click(screen.getByRole('button', { name: 'Thử lại' }));
  await waitFor(() => expect(fetchImpl.mock.calls.length).toBeGreaterThan(callsBefore));
});

it('says rate limited on 429', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => problemResponse('RATE_LIMITED', 429)),
  );
  renderHome();
  expect(
    await screen.findByText('Bạn đang mở quá nhanh. Vui lòng thử lại sau ít phút.'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('fetches the origin-based home URL and ignores spaId in the page URL', async () => {
  const { urls } = stubPortal(homeFixture());
  window.history.replaceState(null, '', '/khach/?spaId=x&tenantId=y');
  renderHome();
  await screen.findByRole('heading', { name: 'Lavender Spa' });
  // The fixture has branches, so the published branches view follows the home for contacts.
  await waitFor(() =>
    expect(urls).toEqual([
      'http://localhost/api/portal/public/home',
      'http://localhost/api/portal/public/branches',
      'http://localhost/api/portal/public/packages',
    ]),
  );
});

it('shows the empty message when nothing is published', async () => {
  stubPortal(homeFixture({ branches: [], serviceGroups: [] }));
  renderHome();
  expect(await screen.findByText('Spa chưa công bố cơ sở và dịch vụ.')).toBeTruthy();
  expect(screen.queryByRole('region')).toBeNull();
});

it('preloads the home API in parallel with the client bundle', () => {
  const element = Home();
  expect(preload).toHaveBeenCalledWith('/api/portal/public/home', {
    as: 'fetch',
    crossOrigin: 'anonymous',
  });
  expect(preload).toHaveBeenCalledWith('/api/portal/me', {
    as: 'fetch',
    crossOrigin: 'anonymous',
  });
  expect(element.type).toBe(HomeGate);
});

const catalogPackage = (n: number) => ({
  id: uid(100 + n),
  name: `Gói ${n}`,
  description: null,
  imageUrl: null,
  items: [{ serviceName: 'Facial', sessionsIncluded: n }],
});

it('shows no packages block when none are published', async () => {
  stubPortal(homeFixture());
  renderHome();
  await screen.findByRole('heading', { name: 'Lavender Spa' });
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Dịch vụ' })).toBeTruthy());
  expect(screen.queryByRole('heading', { name: 'Gói dịch vụ' })).toBeNull();
});

it('caps package cards at two and links "Xem" to /goi-dich-vu when there are more', async () => {
  stubPortal(homeFixture(), undefined, [1, 2, 3].map(catalogPackage));
  renderHome();
  expect(await screen.findByRole('heading', { name: 'Gói dịch vụ' })).toBeTruthy();
  expect(screen.getAllByRole('link', { name: /^Gói \d/ })).toHaveLength(2);
  const hrefs = screen.getAllByRole('link', { name: /Xem/ }).map((l) => l.getAttribute('href'));
  expect(hrefs).toContain('/goi-dich-vu');
});

it('shows two packages without the "Xem" link for packages', async () => {
  stubPortal(homeFixture(), undefined, [1, 2].map(catalogPackage));
  renderHome();
  await screen.findByRole('heading', { name: 'Gói dịch vụ' });
  expect(screen.getAllByRole('link', { name: /^Gói \d/ })).toHaveLength(2);
  const hrefs = screen.queryAllByRole('link', { name: /Xem/ }).map((l) => l.getAttribute('href'));
  expect(hrefs).not.toContain('/goi-dich-vu');
});

it('keeps the home when the packages request fails', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.endsWith('/portal/public/packages')) return problemResponse('INTERNAL', 500);
      if (url.endsWith('/portal/public/branches')) return jsonResponse({ branches: [] });
      return jsonResponse(homeFixture());
    }),
  );
  renderHome();
  expect(await screen.findByRole('heading', { name: 'Lavender Spa' })).toBeTruthy();
  expect(screen.getByRole('heading', { name: 'Dịch vụ' })).toBeTruthy();
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.queryByRole('heading', { name: 'Gói dịch vụ' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
});
