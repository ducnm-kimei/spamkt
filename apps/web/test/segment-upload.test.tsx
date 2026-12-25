// @vitest-environment jsdom
// segment-import-spec.md: a list becomes a segment; its uncertain rows are decided by a person.
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { SegmentListPage } from '../components/campaign/segment-list-page';
import type { Me } from '../lib/auth/use-me';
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
