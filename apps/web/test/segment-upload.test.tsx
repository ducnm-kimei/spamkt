// @vitest-environment jsdom
// segment-import-spec.md: a list becomes a segment; its uncertain rows are decided by a person.
import { QueryClient } from '@tanstack/react-query';
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { SegmentListPage } from '../components/campaign/segment-list-page';
import type { Me } from '../lib/auth/use-me';
import { XLSX_MEDIA_TYPE } from '../lib/customers/import';
import {
  type Call,
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  renderScreen,
  uid,
} from './helpers/api-harness';

let params = new URLSearchParams();
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/campaign/segment',
  useSearchParams: () => params,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
beforeAll(polyfillDialog);
beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me = {
  ...ownerMe,
  permissions: {
    ...ownerMe.permissions,
    'campaign.create': ALL,
    'customer.import': ALL,
    'customer.view': ALL,
    'channel.view': ALL,
  },
} as unknown as Me;
const [IMPORT, SEGMENT, OLD] = [uid(80), uid(81), uid(82)];
const list = (over: object = {}) => ({
  id: IMPORT,
  status: 'completed',
  rowCount: 70,
  processedRows: 70,
  matched: 5,
  applied: 5,
  unmatched: 65,
  matchedBy: { code_name: 5 },
  reasons: { lookup_waiting: 61, needs_review: 1, zalo_not_found: 3 },
  failureCode: null,
  createdAt: '2026-12-25T00:00:00Z',
  completedAt: '2026-12-25T00:01:00Z',
  fileExpiresAt: '2027-01-01T00:00:00Z',
  fileAvailable: true,
  segment: { id: SEGMENT, channelAccountId: uid(9), lookupStatus: 'running' },
  ...over,
});
const segment = {
  id: SEGMENT,
  name: 'Khách cũ',
  branchId: null,
  status: 'active',
  version: 1,
  filter: { importId: IMPORT },
  filterVersion: 2,
  createdAt: '2026-12-25T00:00:00Z',
  updatedAt: '2026-12-25T00:00:00Z',
};
const review = {
  row: 7,
  outcome: 'unmatched',
  matchedBy: null,
  reason: 'needs_review',
  code: null,
  name: 'Thu Thử',
  phoneMasked: '09xx xxx 123',
  customer: null,
  zaloName: 'Thu Zalo',
  candidates: [
    { id: OLD, alias: 'chị Thu nail', fullName: null, zaloName: 'Thu Zalo', code: 'KH01' },
  ],
  filled: [],
  kept: [],
  warning: null,
};
const setup = (extra: (c: Call) => Response | undefined = () => undefined) =>
  mockApi((c) => {
    const own = extra(c);
    if (own) return own;
    if (c.path === '/me') return json(me);
    if (c.path === '/segments' && c.method === 'GET') return json({ items: [], nextCursor: null });
    if (c.path === `/segments/${SEGMENT}`) return json(segment);
    if (c.path === `/customers/match-imports/${IMPORT}`) return json(list());
    if (c.path === `/customers/match-imports/${IMPORT}/rows`)
      return json({ items: [review], nextCursor: null });
    return undefined;
  });

it('offers the upload only with customer.import', async () => {
  setup();
  renderScreen(<SegmentListPage me={me} />);
  expect(
    (await screen.findByRole('link', { name: 'Tải lên danh sách' })).getAttribute('href'),
  ).toBe('/campaign/segment?sua=tai-len');
  cleanup();
  const rest = { ...me.permissions, 'customer.import': undefined };
  renderScreen(<SegmentListPage me={{ ...me, permissions: rest } as unknown as Me} />);
  await screen.findByRole('link', { name: '+ Segment mới' });
  expect(screen.queryByRole('link', { name: 'Tải lên danh sách' })).toBeNull();
});

it('shows progress and sends the decision of a person', async () => {
  params = new URLSearchParams({ sua: SEGMENT });
  const decided: unknown[] = [];
  setup((c) => {
    if (c.path !== `/customers/match-imports/${IMPORT}/rows/7/decision`) return undefined;
    decided.push(c.body);
    return json(list({ applied: 6 }));
  });
  renderScreen(<SegmentListPage me={me} />);
  await screen.findByText(/Đang tra dần 61 SĐT trên Zalo, còn khoảng 3 giờ/u);
  // No condition can be mixed with a list.
  expect(screen.queryByText('Giai đoạn')).toBeNull();
  await screen.findByText(/Tên gợi nhớ: chị Thu nail/u);
  await userEvent.click(screen.getByRole('button', { name: 'Gộp vào chị Thu nail' }));
  await waitFor(() => expect(decided).toEqual([{ action: 'merge', customerId: OLD }]));
  await userEvent.click(screen.getByRole('button', { name: 'Tạo khách mới cho dòng 7' }));
  await waitFor(() => expect(decided).toHaveLength(2));
  expect(decided[1]).toEqual({ action: 'create' });
});

it('lets a person join a row with another name, or have someone else looked up', async () => {
  params = new URLSearchParams({ sua: SEGMENT });
  const decided: unknown[] = [];
  const row = { ...review, reason: 'name_mismatch', code: 'KH01', zaloName: null };
  setup((c) => {
    if (c.path === `/customers/match-imports/${IMPORT}`)
      return json(list({ reasons: { name_mismatch: 2 } }));
    if (c.path === `/customers/match-imports/${IMPORT}/rows`)
      return json({ items: [row, { ...row, row: 8, phoneMasked: null }], nextCursor: null });
    if (!c.path.endsWith('/decision')) return undefined;
    decided.push([c.path.split('/').at(-2), c.body]);
    return json(list({ reasons: { name_mismatch: 2 } }));
  });
  renderScreen(<SegmentListPage me={me} />);
  await screen.findByRole('heading', { name: 'Mã khớp nhưng có thể là của người khác' });
  expect(screen.queryByText('Tên Zalo tra được:')).toBeNull();
  await userEvent.click(
    (await screen.findAllByRole('button', { name: 'Gộp vào chị Thu nail' }))[0]!,
  );
  await waitFor(() => expect(decided).toEqual([['7', { action: 'merge', customerId: OLD }]]));
  await userEvent.click(screen.getByRole('button', { name: 'Dòng 7 là người khác, tra Zalo' }));
  await waitFor(() => expect(decided[1]).toEqual(['7', { action: 'lookup' }]));
  // Nothing to look up without a phone.
  await userEvent.click(screen.getByRole('button', { name: 'Tạo khách mới cho dòng 8' }));
  await waitFor(() => expect(decided[2]).toEqual(['8', { action: 'create' }]));
});

const health = (sessionState: string) =>
  json({
    items: [
      { id: uid(9), displayName: 'Zalo A', branchName: 'Cơ sở A', branchId: uid(5), sessionState },
    ],
  });

it('uploads, warns about the lookups and a lost Zalo, then follows the new segment', async () => {
  params = new URLSearchParams({ sua: 'tai-len' });
  let made = false;
  setup((c) => {
    if (c.path === '/customers/match-imports' && c.method === 'POST')
      return json(list({ status: 'previewed', applied: 0, segment: null }), 201);
    if (c.path === '/channel-accounts/health') return health('qr_required');
    if (c.path === `/customers/match-imports/${IMPORT}/segment`) {
      made = true;
      return json(segment, 201);
    }
    if (c.path === `/customers/match-imports/${IMPORT}`)
      return json(
        made
          ? list()
          : list({ status: 'previewed', applied: 0, segment: null, reasons: { name_many: 60 } }),
      );
    return undefined;
  });
  // The app's own staleTime: a cached preview is not read again by itself.
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: 30_000 } },
  });
  renderScreen(<SegmentListPage me={me} />, client);
  const input = await waitFor(() => {
    const found = document.querySelector<HTMLInputElement>('input[type=file]');
    if (found === null) throw new Error('no file input');
    return found;
  });
  await userEvent.upload(input, new File(['x'], 'khach.xlsx', { type: XLSX_MEDIA_TYPE }));
  const start = screen.queryByRole('button', { name: /Kiểm tra|Xem trước|Tải lên/u });
  if (start !== null) await userEvent.click(start);
  // Names several customers share are looked up too.
  await screen.findByText(/Khoảng 60 dòng .* mất chừng 3 giờ/u);
  await screen.findByText(/Zalo này đang mất kết nối/u);
  await userEvent.type(screen.getByRole('textbox', { name: 'Tên segment' }), 'Khách cũ');
  await userEvent.click(screen.getByRole('button', { name: 'Tạo segment' }));
  await waitFor(() => expect(replace).toHaveBeenCalledWith(`/campaign/segment?sua=${SEGMENT}`));
  params = new URLSearchParams({ sua: SEGMENT });
  cleanup();
  renderScreen(<SegmentListPage me={me} />, client);
  await screen.findByText(/Đang tra dần 61 SĐT/u);
});

it('tells a refusal from a lost connection', async () => {
  params = new URLSearchParams({ sua: SEGMENT });
  let code = 503;
  setup((c) =>
    c.path === `/customers/match-imports/${IMPORT}`
      ? json({ status: code, code: 'X' }, code)
      : undefined,
  );
  renderScreen(<SegmentListPage me={me} />);
  await waitFor(() => expect(screen.queryAllByRole('alert').length).toBeGreaterThan(0));
  expect(screen.queryByText(/Chỉ người tải lên/u)).toBeNull();
  cleanup();
  code = 404;
  renderScreen(<SegmentListPage me={me} />);
  await screen.findByText(/Chỉ người tải lên/u);
});
