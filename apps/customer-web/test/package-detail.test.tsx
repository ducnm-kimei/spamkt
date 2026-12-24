// @vitest-environment jsdom
// @vitest-environment-options { "url": "http://localhost/" }
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PackageDetail } from '../components/package-detail';
import { PortalQueryProvider } from '../lib/portal/public';

vi.mock('next/navigation', () => ({
  usePathname: () => '/lieu-trinh/x',
  useRouter: () => ({ replace: vi.fn() }),
}));

const uid = (n: number) => `00000000-0000-7000-8000-${String(n).padStart(12, '0')}`;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
const problem = (code: string, status: number) =>
  json({ type: 'about:blank', title: 'E', status, code, instance: '/x', requestId: 't' }, status);

const ID = uid(1);
const item = (n: number, serviceName: string, used: number, total: number) => ({
  id: uid(n),
  serviceName,
  sessionsIncluded: total,
  used,
  remaining: total - used,
});
const detail = (over: Record<string, unknown> = {}) => ({
  id: ID,
  title: 'Trị nám Melasma 10 buổi',
  displayStatus: 'active',
  branchName: 'Cơ sở mẫu 1',
  expiresOn: '2027-03-31',
  daysLeft: null,
  nextSessionAt: null,
  totalSessions: 10,
  usedSessions: 6,
  remainingSessions: 4,
  items: [item(11, 'Chăm sóc da', 4, 6), item(12, 'Điều trị nám', 2, 4)],
  upcoming: [],
  reminderText: null,
  ...over,
});
const row = (n: number, at: string, source: 'auto' | 'manual', serviceName = 'Chăm sóc da') => ({
  id: uid(100 + n),
  at,
  serviceName,
  source,
});

interface World {
  cursors: (string | null)[];
  detail: () => Response;
  sessions: (cursor: string | null) => Response;
}
let world: World;

beforeEach(() => {
  world = {
    cursors: [],
    detail: () => json(detail()),
    sessions: () =>
      json({
        items: [
          row(1, '2026-12-16T03:00:00Z', 'auto'),
          row(2, '2026-12-09T03:00:00Z', 'manual', 'Điều trị nám'),
          row(3, '2026-12-02T03:00:00Z', 'auto'),
        ],
        nextCursor: null,
      }),
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      const req = input as Request;
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/api/, '');
      if (path === '/portal/public/home') return json({});
      if (path === '/portal/me') {
        return json({
          account: { phoneMasked: '09xx xxx 123', termsVersion: 'v1' },
          customer: null,
        });
      }
      if (path === '/portal/me/consents') {
        return json({
          portalClinicalView: null,
          clinicalDataGranted: true,
          clinicalViewAllowed: false,
          currentTextVersion: 'system-v1',
        });
      }
      if (path === `/portal/me/packages/${ID}`) return world.detail();
      if (path === `/portal/me/packages/${ID}/sessions`) {
        world.cursors.push(url.searchParams.get('cursor'));
        return world.sessions(url.searchParams.get('cursor'));
      }
      return problem('NOT_FOUND', 404);
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const mount = () =>
  render(
    <PortalQueryProvider>
      <PackageDetail id={ID} />
    </PortalQueryProvider>,
  );

it('shows the title, per-item progress, expiry and the back link', async () => {
  mount();
  expect(
    await screen.findByRole('heading', { level: 1, name: 'Trị nám Melasma 10 buổi' }),
  ).toBeTruthy();
  expect(await screen.findByText('Chăm sóc da 4/6')).toBeTruthy();
  expect(screen.getAllByRole('progressbar').length).toBeGreaterThanOrEqual(3);
  expect(screen.getByText('Hạn 31/03/2027')).toBeTruthy();
  expect(
    screen.getByRole('link', { name: 'Quay lại danh sách liệu trình' }).getAttribute('href'),
  ).toBe('/lieu-trinh');
});

it('shows the days-left badge only when the package is about to expire (S31-06)', async () => {
  world.detail = () => json(detail({ daysLeft: 3 }));
  mount();
  expect(await screen.findByText('Còn 3 ngày')).toBeTruthy();
  expect(screen.getByText('Đang dùng')).toBeTruthy();
  expect(screen.getByText('Hạn 31/03/2027')).toBeTruthy();
});

it('shows no days-left badge for a package that is not about to expire (S31-06)', async () => {
  mount();
  expect(await screen.findByText('Hạn 31/03/2027')).toBeTruthy();
  expect(screen.queryByText(/Còn \d+ ngày|Hết hạn hôm nay/)).toBeNull();
});

it('lists the timeline in the returned order with the source and nothing internal', async () => {
  world.sessions = () =>
    json({
      items: [
        { ...row(1, '2026-12-16T03:00:00Z', 'auto'), reason: 'bí mật', actorName: 'Nhân viên X' },
        row(2, '2026-12-09T03:00:00Z', 'manual', 'Điều trị nám'),
        row(3, '2026-12-02T03:00:00Z', 'auto'),
      ],
      nextCursor: null,
    });
  const view = mount();
  await screen.findByText(/16\/12 Chăm sóc da/);
  const list = view.container.querySelector('ol.khach-timeline')!;
  const texts = [...list.querySelectorAll('li')].map((li) => li.textContent ?? '');
  expect(texts[0]).toContain('16/12');
  expect(texts[0]).toContain('tự động');
  expect(texts[1]).toContain('09/12');
  expect(texts[1]).toContain('trừ tay');
  expect(texts[2]).toContain('02/12');
  expect(document.body.textContent).not.toContain('bí mật');
  expect(document.body.textContent).not.toContain('Nhân viên X');
});

it('loads more sessions with the cursor and appends them', async () => {
  world.sessions = (cursor) =>
    cursor === null
      ? json({ items: [row(1, '2026-12-16T03:00:00Z', 'auto')], nextCursor: 'c1' })
      : json({ items: [row(2, '2026-11-01T03:00:00Z', 'manual')], nextCursor: null });
  const view = mount();
  await userEvent.click(await screen.findByRole('button', { name: 'Xem thêm buổi đã làm' }));
  await waitFor(() =>
    expect(view.container.querySelectorAll('ol.khach-timeline li')).toHaveLength(2),
  );
  expect(world.cursors).toEqual([null, 'c1']);
});

it('shows a timeline alert when only the sessions request fails, keeping the rest', async () => {
  world.sessions = () => problem('INTERNAL', 500);
  mount();
  expect(
    await screen.findByText('Không tải được lịch sử sử dụng.', {}, { timeout: 8000 }),
  ).toBeTruthy();
  expect(screen.getByText('Chăm sóc da 4/6')).toBeTruthy();
}, 15000);

it('trang 2 lỗi vẫn giữ trang 1', async () => {
  world.sessions = (cursor) =>
    cursor === null
      ? json({ items: [row(1, '2026-12-16T03:00:00Z', 'auto')], nextCursor: 'c1' })
      : problem('INTERNAL', 500);
  const view = mount();
  await userEvent.click(await screen.findByRole('button', { name: 'Xem thêm buổi đã làm' }));
  expect(
    await screen.findByText('Không tải được lịch sử sử dụng.', {}, { timeout: 8000 }),
  ).toBeTruthy();
  expect(view.container.querySelectorAll('ol.khach-timeline li')).toHaveLength(1);
  expect(screen.getByText(/16\/12 Chăm sóc da/)).toBeTruthy();
}, 15000);

it('shows the empty timeline notice when there are no sessions', async () => {
  world.sessions = () => json({ items: [], nextCursor: null });
  mount();
  expect(await screen.findByText('Chưa có buổi nào được ghi nhận.')).toBeTruthy();
});

it('shows the upcoming appointment and the spa reminder', async () => {
  world.detail = () =>
    json(
      detail({
        upcoming: [
          {
            id: uid(300),
            startsAt: '2026-12-20T07:30:00Z',
            serviceName: 'Điều trị nám',
            branchName: 'Cơ sở mẫu 1',
          },
        ],
        reminderText: 'Đến trước 10 phút.',
      }),
    );
  mount();
  expect(await screen.findByText(/20\/12 14:30 · Cơ sở mẫu 1/)).toBeTruthy();
  expect(screen.getByText('Đến trước 10 phút.')).toBeTruthy();
});

it('shows the empty upcoming text when there is none', async () => {
  mount();
  expect(await screen.findByText('Chưa có lịch hẹn cho buổi tiếp theo.')).toBeTruthy();
});

it('groups the remaining sessions per item', async () => {
  world.detail = () =>
    json(
      detail({
        items: [
          item(11, 'Chăm sóc da', 4, 6),
          item(12, 'Điều trị nám', 2, 4),
          item(13, 'Xông', 5, 6),
        ],
      }),
    );
  mount();
  expect(await screen.findByText('Buổi 5–6 · Chăm sóc da')).toBeTruthy();
  expect(screen.getByText('Buổi 3–4 · Điều trị nám')).toBeTruthy();
  expect(screen.getByText('Buổi 6 · Xông')).toBeTruthy();
});

it('leaves out sessions converted to balance (S33-01d)', async () => {
  world.detail = () =>
    json(
      detail({
        items: [
          { ...item(11, 'Chăm sóc da', 2, 10), remaining: 5 },
          { ...item(12, 'Điều trị nám', 1, 4), remaining: 0 },
        ],
      }),
    );
  mount();
  expect(await screen.findByText('Buổi 3–7 · Chăm sóc da')).toBeTruthy();
  expect(screen.queryByText(/^Buổi .* · Điều trị nám$/)).toBeNull();
});

it.each(['completed', 'expired'])('hides upcoming and remaining when %s', async (status) => {
  world.detail = () => json(detail({ displayStatus: status }));
  mount();
  await screen.findByText('Lịch sử sử dụng dịch vụ');
  expect(screen.queryByText('Buổi sắp tới')).toBeNull();
  expect(screen.queryByText('Chưa làm')).toBeNull();
});

it('does not show fields the server must not send', async () => {
  world.detail = () =>
    json(
      detail({
        reason: 'lý do nội bộ',
        actorName: 'Nhân viên Y',
        appointmentId: uid(999),
        referencePriceVnd: 1234567,
      }),
    );
  mount();
  await screen.findByText('Chăm sóc da 4/6');
  const text = document.body.textContent ?? '';
  for (const hidden of ['lý do nội bộ', 'Nhân viên Y', '1234567', '1.234.567', uid(999)]) {
    expect(text).not.toContain(hidden);
  }
});

it('shows the not-found card with a link to the list on 404', async () => {
  world.detail = () => problem('NOT_FOUND', 404);
  mount();
  expect(await screen.findByText('Không tìm thấy liệu trình này')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Về danh sách liệu trình' }).getAttribute('href')).toBe(
    '/lieu-trinh',
  );
});

it('shows the unavailable notice on 404 PORTAL_UNAVAILABLE', async () => {
  world.detail = () => problem('PORTAL_UNAVAILABLE', 404);
  mount();
  expect(await screen.findByText('App của spa chưa mở.')).toBeTruthy();
});

it('shows the guest card on 401', async () => {
  world.detail = () => problem('PORTAL_SESSION_INVALID', 401);
  mount();
  const link = await screen.findByRole('link', { name: 'Đăng nhập' });
  expect(link.getAttribute('href')).toContain('/dang-nhap?tiep-tuc=/lieu-trinh');
});

it('shows an alert with retry on 500', async () => {
  world.detail = () => problem('INTERNAL', 500);
  mount();
  expect(await screen.findByRole('alert', {}, { timeout: 8000 })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Thử lại' })).toBeTruthy();
}, 15000);

it('shows a time package without progress bars or sessions left to do (S31-03)', async () => {
  world.detail = () =>
    json(
      detail({
        totalSessions: null,
        usedSessions: 7,
        remainingSessions: null,
        items: [
          {
            id: uid(11),
            serviceName: 'Chăm sóc da',
            sessionsIncluded: null,
            used: 7,
            remaining: null,
          },
        ],
      }),
    );
  mount();
  expect(await screen.findByText('Đã làm 7 buổi · Không giới hạn')).toBeTruthy();
  expect(screen.getByText('Chăm sóc da: 7 buổi')).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(screen.queryByRole('heading', { name: 'Chưa làm' })).toBeNull();
});
