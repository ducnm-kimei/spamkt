// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { HomeGate } from '../components/member-home';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({ usePathname: () => '/' }));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const problem = (status: number, code: string) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);

const home = (phase2: boolean) => ({
  spa: {
    displayName: 'Lavender Spa',
    intro: null,
    primaryColor: 'b6457f',
    showPrices: true,
    termsVersion: null,
    logoUrl: null,
    coverUrl: null,
  },
  branches: [],
  serviceGroups: [],
  features: { phase2 },
});
const appt = (n: number, status: string) => ({
  id: uid(n),
  status,
  serviceName: `Dịch vụ ${n}`,
  branchName: 'Cơ sở Quận 1',
  startsAt: '2099-12-20T07:30:00Z',
  endsAt: '2099-12-20T08:30:00Z',
  proposal: null,
  version: 1,
});
const pack = (n: number, displayStatus: string) => ({
  id: uid(100 + n),
  title: `Gói ${n}`,
  displayStatus,
  branchName: 'Cơ sở Quận 1',
  expiresOn: null,
  daysLeft: null,
  nextSessionAt: null,
  totalSessions: 10,
  usedSessions: n,
  remainingSessions: 10 - n,
  items: [],
});
const branch = {
  id: uid(1),
  name: 'Cơ sở Quận 1',
  address: null,
  publicPhoneE164: '+84901234567',
  zaloUrl: null,
};

interface Stub {
  me?: () => Response | Promise<Response>;
  phase2?: boolean;
  upcoming?: () => Response;
  packages?: () => Response;
  branches?: unknown[];
}
function stub(options: Stub = {}) {
  const urls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      urls.push(url);
      if (url.includes('/portal/public/home')) return json(home(options.phase2 === true));
      if (url.includes('/portal/public/branches'))
        return json({ branches: options.branches ?? [] });
      if (url.includes('/portal/me/appointments'))
        return (options.upcoming ?? (() => json({ items: [], nextCursor: null })))();
      if (url.includes('/portal/me/packages'))
        return (
          options.packages ??
          (() =>
            json({
              summary: { activeCount: 0, usedSessions: 0, totalSessions: 0 },
              items: [],
              nextCursor: null,
            }))
        )();
      if (url.endsWith('/portal/me'))
        return (
          options.me ??
          (() =>
            json({
              account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' },
              customer: { displayName: 'Nguyễn Thị Lan' },
            }))
        )();
      return problem(404, 'NOT_FOUND');
    }),
  );
  return urls;
}
const renderGate = () =>
  render(
    <PortalQueryProvider>
      <HomeGate />
    </PortalQueryProvider>,
  );
const hrefs = () => screen.getAllByRole('link').map((a) => a.getAttribute('href'));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each([
  ['401', () => problem(401, 'PORTAL_SESSION_INVALID')],
  ['404', () => problem(404, 'PORTAL_UNAVAILABLE')],
  ['network', () => Promise.reject(new TypeError('offline'))],
])('shows the public home when me fails (%s)', async (_name, me) => {
  stub({ me });
  renderGate();
  await waitFor(() => expect(screen.queryByText(/Xin chào/)).toBeNull());
  expect(await screen.findByRole('heading', { name: /Lavender Spa|Trang chủ/ })).toBeTruthy();
  expect(screen.queryByText(/Xin chào/)).toBeNull();
});

it('shows only the skeleton while me is pending', () => {
  stub({ me: () => new Promise<Response>(() => undefined) });
  renderGate();
  expect(screen.getByRole('status').getAttribute('aria-label')).toBe('Đang tải nội dung spa');
  expect(screen.queryByText(/Xin chào/)).toBeNull();
});

it('greets the signed-in customer, with no phone and a generic greeting without a name', async () => {
  stub();
  renderGate();
  expect(await screen.findByText('Xin chào, Nguyễn Thị Lan')).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/09|xxx/);
  cleanup();
  stub({
    me: () => json({ account: { phoneMasked: '09xx xxx 123' }, customer: { displayName: null } }),
  });
  renderGate();
  expect(await screen.findByRole('heading', { name: 'Xin chào' })).toBeTruthy();
  expect(document.body.textContent).not.toMatch(/09|xxx/);
});

it('flag off: treatments, appointments and booking shortcuts, no phase 2 rows', async () => {
  stub();
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  expect(hrefs()).toEqual(expect.arrayContaining(['/lieu-trinh', '/lich-hen', '/dat-lich']));
  expect(hrefs()).not.toContain('/don-hang');
  expect(screen.queryByText(/Hạng thành viên/)).toBeNull();
  expect(screen.queryByText('Ưu đãi dành riêng cho bạn')).toBeNull();
});

it('links the showcase CTA as a full-width block on the member home', async () => {
  stub();
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  const cta = screen.getByRole('link', { name: 'Xem dịch vụ, gói và sản phẩm của spa' });
  expect(cta.getAttribute('href')).toBe('/gioi-thieu');
  expect(cta.className).toContain('khach-action');
  expect(cta.className).toContain('khach-action-block');
});

it('keeps the shortcuts unchanged around the showcase CTA', async () => {
  stub();
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  expect(hrefs()).toEqual(expect.arrayContaining(['/lieu-trinh', '/lich-hen', '/dat-lich']));
  expect(screen.getByRole('navigation', { name: 'Lối tắt' })).toBeTruthy();
});

it('flag on: orders shortcut replaces appointments, member rows and offers show', async () => {
  stub({ phase2: true, upcoming: () => json({ items: [appt(1, 'confirmed')], nextCursor: null }) });
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  expect(await screen.findByText('Hạng thành viên: —')).toBeTruthy();
  expect(screen.getAllByText('—')).toHaveLength(3);
  expect(await screen.findByText('Chưa có ưu đãi.')).toBeTruthy();
  const nav = screen.getByRole('navigation', { name: 'Lối tắt' });
  const navHrefs = Array.from(nav.querySelectorAll('a')).map((a) => a.getAttribute('href'));
  expect(navHrefs).toContain('/don-hang');
  expect(navHrefs).not.toContain('/lich-hen');
  await waitFor(() => expect(hrefs().filter((h) => h === '/lich-hen').length).toBeGreaterThan(0));
});

it('flag on: keeps the orders shortcut and a single showcase CTA', async () => {
  stub({ phase2: true });
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  const nav = screen.getByRole('navigation', { name: 'Lối tắt' });
  const navHrefs = Array.from(nav.querySelectorAll('a')).map((a) => a.getAttribute('href'));
  expect(navHrefs).toContain('/don-hang');
  const ctas = screen.getAllByRole('link', { name: 'Xem dịch vụ, gói và sản phẩm của spa' });
  expect(ctas).toHaveLength(1);
});

it('groups the hero, phase rows and shortcuts in one spaced home section', async () => {
  stub({ phase2: true });
  renderGate();
  const nav = await screen.findByRole('navigation', { name: 'Lối tắt' });
  const top = nav.parentElement;
  expect(top?.className).toBe('khach-home-top');
  expect(top?.querySelector('.khach-member-hero')).toBeTruthy();
  expect(top?.querySelector('.khach-summary')).toBeTruthy();
});

it('upcoming card is the first pending/proposed/confirmed appointment', async () => {
  stub({
    upcoming: () =>
      json({
        items: [
          appt(1, 'completed'),
          appt(2, 'cancelled'),
          appt(3, 'confirmed'),
          appt(4, 'pending'),
        ],
        nextCursor: null,
      }),
  });
  renderGate();
  expect(await screen.findByText('Dịch vụ 3')).toBeTruthy();
  expect(screen.queryByText('Dịch vụ 1')).toBeNull();
  expect(screen.queryByText('Dịch vụ 4')).toBeNull();
  expect(screen.getByText('Đã xác nhận')).toBeTruthy();
});

it('history-only or empty upcoming shows the empty card with a booking link', async () => {
  stub({ upcoming: () => json({ items: [appt(1, 'completed')], nextCursor: null }) });
  renderGate();
  expect(await screen.findByText('Bạn chưa có lịch sắp tới.')).toBeTruthy();
  expect(hrefs().filter((h) => h === '/dat-lich').length).toBeGreaterThanOrEqual(2);
});

it('skips a visit whose time has passed, even while its status is still open', async () => {
  const past = { startsAt: '2020-01-01T01:00:00Z', endsAt: '2020-01-01T02:00:00Z' };
  stub({
    upcoming: () =>
      json({ items: [{ ...appt(1, 'confirmed'), ...past }, appt(2, 'pending')], nextCursor: null }),
  });
  renderGate();
  expect(await screen.findByText('Dịch vụ 2')).toBeTruthy();
  expect(screen.queryByText('Dịch vụ 1')).toBeNull();
});

it('keeps a proposal whose proposed time is still ahead', async () => {
  const past = { startsAt: '2020-01-01T01:00:00Z', endsAt: '2020-01-01T02:00:00Z' };
  const proposal = {
    startsAt: '2099-01-01T01:00:00Z',
    endsAt: '2099-01-01T02:00:00Z',
    expiresAt: '2099-01-01T00:00:00Z',
  };
  stub({
    upcoming: () =>
      json({ items: [{ ...appt(1, 'proposed'), ...past, proposal }], nextCursor: null }),
  });
  renderGate();
  expect(await screen.findByText('Dịch vụ 1')).toBeTruthy();
});

it('lists the first two active or near-empty packages with links', async () => {
  stub({
    packages: () =>
      json({
        summary: { activeCount: 4, usedSessions: 0, totalSessions: 40 },
        items: [pack(1, 'completed'), pack(2, 'active'), pack(3, 'near_empty'), pack(4, 'active')],
        nextCursor: null,
      }),
  });
  renderGate();
  expect(await screen.findByText('Gói 2')).toBeTruthy();
  expect(screen.getByText('Gói 3')).toBeTruthy();
  expect(screen.queryByText('Gói 1')).toBeNull();
  expect(screen.queryByText('Gói 4')).toBeNull();
  expect(hrefs()).toContain(`/lieu-trinh/${uid(102)}`);
});

it('no active packages shows the empty text', async () => {
  stub();
  renderGate();
  expect(
    await screen.findByText('Bạn chưa có liệu trình nào. Spa sẽ thêm khi bạn mua gói.'),
  ).toBeTruthy();
});

it('a failing appointments section does not hide packages, and the reverse', async () => {
  stub({
    upcoming: () => problem(403, 'FORBIDDEN'),
    packages: () =>
      json({
        summary: { activeCount: 1, usedSessions: 0, totalSessions: 10 },
        items: [pack(2, 'active')],
        nextCursor: null,
      }),
  });
  renderGate();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(await screen.findByText('Gói 2')).toBeTruthy();
  cleanup();
  stub({
    upcoming: () => json({ items: [appt(3, 'confirmed')], nextCursor: null }),
    packages: () => problem(403, 'FORBIDDEN'),
  });
  renderGate();
  expect(await screen.findByRole('alert')).toBeTruthy();
  expect(await screen.findByText('Dịch vụ 3')).toBeTruthy();
});

it('never requests clinical, consents, orders or payments', async () => {
  const urls = stub({ phase2: true });
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  await screen.findByText('Chưa có ưu đãi.');
  expect(urls.filter((u) => /clinical|consents|orders|payments/.test(u))).toEqual([]);
});

it('shows the contact shortcut only with a contactable branch', async () => {
  stub({ branches: [branch] });
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  expect(await screen.findByRole('button', { name: 'Liên hệ spa' })).toBeTruthy();
  cleanup();
  stub({ branches: [{ ...branch, publicPhoneE164: null }] });
  renderGate();
  await screen.findByText('Xin chào, Nguyễn Thị Lan');
  expect(screen.queryByRole('button', { name: 'Liên hệ spa' })).toBeNull();
});
