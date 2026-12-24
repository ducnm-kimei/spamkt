// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import BranchesPage from '../app/co-so/[[...id]]/page';
import { BranchDetail, BranchList } from '../components/branch-views';
import { clearDraft, loadDraft } from '../lib/return-flow';
import { PortalQueryProvider, type PublicBranchDetail } from '../lib/portal/public';

const { notFound } = vi.hoisted(() => ({
  notFound: vi.fn(() => {
    throw new Error('NEXT_NOT_FOUND');
  }),
}));
vi.mock('next/navigation', () => ({ usePathname: () => '/co-so', notFound }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

const problemResponse = (code: string, status: number) =>
  jsonResponse(
    { type: 'about:blank', title: 'Error', status, code, instance: '/x', requestId: 't' },
    status,
  );

function detailFixture(overrides: Partial<PublicBranchDetail> = {}): PublicBranchDetail {
  return {
    id: uid(1),
    name: 'Cơ sở Quận 1',
    address: '123 Nguyễn Huệ, Q.1, TP.HCM',
    publicPhoneE164: '+842812345678',
    zaloUrl: 'https://zalo.me/842812345678',
    openingHours: [
      ...[1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensAt: '09:00', closesAt: '20:00' })),
      { weekday: 7, opensAt: '09:00', closesAt: '18:00' },
    ],
    closures: [{ date: '2027-01-01' }],
    services: [
      {
        id: uid(5),
        name: 'Trị nám Melasma',
        category: 'Điều trị',
        imageUrl: null,
        durationMinutes: 60,
      },
    ],
    ...overrides,
  };
}

function stubFetch(handler: (url: string) => Response) {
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

const withProvider = (node: ReactNode) => render(<PortalQueryProvider>{node}</PortalQueryProvider>);

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  notFound.mockClear();
});

it.each([[['abc']], [['a', 'b']], [[uid(1), 'x']]])('page: id %j is a 404', async (id) => {
  await expect(BranchesPage({ params: Promise.resolve({ id }) })).rejects.toThrow('NEXT_NOT_FOUND');
  expect(notFound).toHaveBeenCalled();
});

it('page: no id renders the branch list', async () => {
  const element = await BranchesPage({ params: Promise.resolve({}) });
  expect(element.type).toBe(BranchList);
  expect(notFound).not.toHaveBeenCalled();
});

it('page: an upper-case UUID reaches BranchDetail lower-cased', async () => {
  const id = 'AAAAAAAA-BBBB-7CCC-8DDD-EEEEEEEEEEEE';
  const element = await BranchesPage({ params: Promise.resolve({ id: [id] }) });
  expect(element.type).toBe(BranchDetail);
  expect(element.props).toEqual({ id: id.toLowerCase() });
});

it('lists published branches as links to their page', async () => {
  stubFetch(() =>
    jsonResponse({
      branches: [
        {
          id: uid(1),
          name: 'Cơ sở Quận 1',
          address: '123 Nguyễn Huệ',
          publicPhoneE164: null,
          zaloUrl: null,
        },
        { id: uid(2), name: 'Cơ sở Thủ Đức', address: null, publicPhoneE164: null, zaloUrl: null },
      ],
    }),
  );
  withProvider(<BranchList />);
  const link = await screen.findByRole('link', { name: /Cơ sở Quận 1/ });
  expect(link.getAttribute('href')).toBe(`/co-so/${uid(1)}`);
  expect(screen.getByRole('link', { name: /Cơ sở Thủ Đức/ }).getAttribute('href')).toBe(
    `/co-so/${uid(2)}`,
  );
});

it('says so when no branch is published', async () => {
  stubFetch(() => jsonResponse({ branches: [] }));
  withProvider(<BranchList />);
  expect(await screen.findByText('Spa chưa công bố cơ sở nào.')).toBeTruthy();
});

it('shows hours, closures, contact and services, today in bold', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Monday 07/12/2026, 10:00 in Vietnam.
  vi.setSystemTime(new Date('2026-12-07T10:00:00+07:00'));
  const urls = stubFetch((url) =>
    url.endsWith('/api/portal/public/home') ? jsonResponse({}) : jsonResponse(detailFixture()),
  );
  withProvider(<BranchDetail id={uid(1)} />);

  expect(await screen.findByRole('heading', { level: 1, name: 'Cơ sở Quận 1' })).toBeTruthy();
  expect(urls.filter((u) => !u.endsWith('/api/portal/public/home'))).toEqual([
    `http://localhost/api/portal/public/branches/${uid(1)}`,
  ]);
  expect(urls).toContain('http://localhost/api/portal/public/home');
  expect(screen.getByText('123 Nguyễn Huệ, Q.1, TP.HCM')).toBeTruthy();

  const today = screen.getByText('T2–T7');
  expect(today.tagName).toBe('STRONG');
  expect(screen.getByText('9:00–20:00').tagName).toBe('STRONG');
  expect(screen.getByText('Đang mở')).toBeTruthy();
  expect(screen.getByText('CN').tagName).toBe('DT');
  expect(screen.getByText('9:00–18:00').tagName).toBe('DD');

  const closures = screen.getByRole('list', { name: 'Ngày nghỉ sắp tới' });
  expect(within(closures).getByRole('listitem').textContent).toBe('01/01/2027');

  expect(screen.getByRole('link', { name: 'Gọi 02812345678' }).getAttribute('href')).toBe(
    'tel:+842812345678',
  );
  const zalo = screen.getByRole('link', { name: 'Nhắn Zalo (mở tab mới)' });
  expect(zalo.getAttribute('href')).toBe('https://zalo.me/842812345678');
  expect(zalo.getAttribute('rel')).toBe('noopener noreferrer');

  expect(screen.getByRole('heading', { name: 'Dịch vụ tại cơ sở' })).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Trị nám Melasma' }).getAttribute('href')).toBe(
    `/dich-vu/${uid(5)}`,
  );
  expect(screen.getByRole('link', { name: 'Quay lại danh sách cơ sở' }).getAttribute('href')).toBe(
    '/co-so',
  );
});

it('marks today closed after hours and hides contact links it does not have', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  // Sunday 13/12/2026, 18:30 in Vietnam: Sunday closes at 18:00.
  vi.setSystemTime(new Date('2026-12-13T18:30:00+07:00'));
  stubFetch(() =>
    jsonResponse(detailFixture({ publicPhoneE164: null, zaloUrl: null, closures: [] })),
  );
  withProvider(<BranchDetail id={uid(1)} />);
  expect(await screen.findByText('Đã đóng')).toBeTruthy();
  expect(screen.getByText('CN').tagName).toBe('STRONG');
  expect(screen.queryByRole('link', { name: /^Gọi/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /Zalo/ })).toBeNull();
  expect(screen.queryByText('Ngày nghỉ sắp tới')).toBeNull();
});

it.each([
  ['NOT_FOUND', 'Không tìm thấy cơ sở này'],
  ['PORTAL_UNAVAILABLE', 'App của spa chưa mở.'],
])('a 404 %s shows "%s"', async (code, text) => {
  stubFetch(() => problemResponse(code, 404));
  withProvider(<BranchDetail id={uid(9)} />);
  expect(await screen.findByText(text)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
});

it('offers a retry on another failure', async () => {
  stubFetch(() => problemResponse('RATE_LIMITED', 429));
  withProvider(<BranchDetail id={uid(1)} />);
  expect(await screen.findByRole('button', { name: 'Thử lại' })).toBeTruthy();
});

it('booking CTA: links to /dat-lich and saves only the branch', async () => {
  clearDraft();
  stubFetch(() => jsonResponse(detailFixture()));
  withProvider(<BranchDetail id={uid(1)} />);
  const link = await screen.findByRole('link', { name: 'Đặt lịch' });
  expect(link.getAttribute('href')).toBe('/dat-lich');
  fireEvent.click(link);
  const draft = loadDraft();
  expect(draft?.branchId).toBe(uid(1));
  expect(draft?.serviceId).toBeUndefined();
  clearDraft();
});

it.each([
  ['NOT_FOUND', 404],
  ['PORTAL_UNAVAILABLE', 404],
  ['BOOM', 500],
])('booking CTA: absent when the branch answers %s', async (code, status) => {
  stubFetch(() => problemResponse(code, status));
  withProvider(<BranchDetail id={uid(1)} />);
  await screen.findByRole(status === 500 ? 'alert' : 'status', {}, { timeout: 4000 });
  expect(screen.queryByRole('link', { name: 'Đặt lịch' })).toBeNull();
});
