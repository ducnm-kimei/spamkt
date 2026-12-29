// @vitest-environment jsdom
// S6-12c: campaign detail (overview), guardrails read-only, history, confirmed cancel.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/campaign/[id]/page';
import { CampaignDetailPage } from '../components/campaign/campaign-detail-page';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
} from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'campaign.approve': ALL },
};
const ID = uid(101);

let captured: () => void = () => undefined;
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => `/campaign/${ID}`,
  useSearchParams: () => new URLSearchParams(),
  notFound: () => {
    throw new Error('NEXT_NOT_FOUND');
  },
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/realtime/realtime-provider', async (original) => ({
  ...(await original<object>()),
  useRealtimeSync: (_events: string[], cb: () => void) => {
    captured = cb;
  },
}));
beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const RULES = {
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};
const detail = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Khuyến mãi tháng 12',
  kind: 'broadcast',
  status: 'running',
  version: 5,
  branchId: uid(2),
  template: 'Chào {ten}, spa có ưu đãi',
  startsAt: '2026-12-01T02:30:00.000Z',
  pauseReason: null,
  pausedBy: null,
  rejectionReason: null,
  editedSinceApproval: false,
  rulesSnapshot: RULES,
  recipientCounts: { pending: 10, queued: 0, sent: 20, unknown: 0, failed: 1, skipped: 3 },
  ...over,
});
const HISTORY = {
  items: [
    {
      actorUserId: uid(1),
      fromStatus: 'draft',
      toStatus: 'scheduled',
      reasonCode: null,
      createdAt: '2026-11-20T01:00:00.000Z',
    },
    {
      actorUserId: null,
      fromStatus: 'scheduled',
      toStatus: 'running',
      reasonCode: null,
      createdAt: '2026-11-21T01:00:00.000Z',
    },
    {
      actorUserId: uid(9),
      fromStatus: 'running',
      toStatus: 'paused',
      reasonCode: 'manual',
      createdAt: '2026-11-22T01:00:00.000Z',
    },
  ],
};
function setup(
  campaign: () => Response = () => json(detail()),
  post: () => Response | Promise<Response> = () => json({}),
  meBody: unknown = me,
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(meBody);
    if (c.path === `/campaigns/${ID}`) return campaign();
    if (c.path === `/campaigns/${ID}/history`) return json(HISTORY);
    if (c.method === 'POST') return post();
    return undefined;
  });
}
const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
const gets = (calls: { path: string; method: string }[]) =>
  calls.filter((c) => c.path === `/campaigns/${ID}` && c.method === 'GET');

describe('campaign detail', () => {
  it('shows name, badge, template, six guardrails without checkboxes, and history', async () => {
    setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Khuyến mãi tháng 12' }),
    ).toBeTruthy();
    expect(screen.getByText('Đang gửi', { selector: 'span' })).toBeTruthy();
    expect(screen.getByText('Broadcast')).toBeTruthy();
    expect(
      screen
        .getAllByRole('term')
        .map((term) => [
          term.textContent,
          within(term.parentElement!).getByRole('definition').textContent,
        ]),
    ).toEqual([
      ['Đã gửi', '20'],
      ['Không rõ', '0'],
      ['Lỗi', '1'],
      ['Bỏ qua', '3'],
      ['Chờ', '10'],
    ]);
    expect(document.querySelector('.whitespace-pre-wrap')?.textContent).toBe(
      'Chào {ten}, spa có ưu đãi',
    );
    const list = screen.getByRole('list', { name: 'Hàng rào an toàn' });
    expect(within(list).getAllByRole('listitem')).toHaveLength(6);
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    await screen.findByText(/Bạn/);
    expect(screen.getByText(/Hệ thống/)).toBeTruthy();
    expect(screen.getByText(/Nhân viên/)).toBeTruthy();
    expect(screen.getByText(/tạm dừng tay/)).toBeTruthy();
    expect(screen.getByText('01/12 09:30')).toBeTruthy();
    expect(screen.getByText('Cơ sở Q1')).toBeTruthy();
    // The replies tab is a label; the overview itself shows no reply or read stats.
    expect(
      screen.queryByText(/Đã xem|Phản hồi|Đặt lịch/, { ignore: 'script, style, [role="tab"]' }),
    ).toBeNull();
    for (const name of [/Sửa/, /Duyệt/, /Từ chối/, /Xuất/])
      expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('says that an uploaded list still brings customers, until the campaign is over', async () => {
    setup(() => json(detail({ listGrowing: true })));
    const { unmount } = renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText(/vẫn đang được tra SĐT trên Zalo/)).toBeTruthy();
    unmount();
    setup(() => json(detail({ listGrowing: true, status: 'cancelled' })));
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('heading', { level: 1, name: 'Khuyến mãi tháng 12' });
    expect(screen.queryByText(/vẫn đang được tra SĐT trên Zalo/)).toBeNull();
  });

  it('renders a template as text', async () => {
    setup(() => json(detail({ template: '<script>x</script>' })));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('<script>x</script>')).toBeTruthy();
    expect(document.querySelector('script')).toBeNull();
  });

  it('keeps the dialog closed on "Giữ lại" and posts nothing', async () => {
    const calls = setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy' }));
    expect(await screen.findByText('Hủy campaign?')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Giữ lại' }));
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
    expect(posts(calls)).toHaveLength(0);
  });

  it('cancels once with the version, closes, and reloads', async () => {
    let release: () => void = () => undefined;
    const calls = setup(undefined, () => new Promise((r) => (release = () => r(json({})))));
    renderScreen(<CampaignDetailPage id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy' }));
    const confirm = await screen.findByRole('button', { name: 'Hủy campaign' });
    await userEvent.click(confirm);
    await userEvent.click(confirm);
    release();
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    const sent = posts(calls);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ path: `/campaigns/${ID}/cancel`, body: { version: 5 } });
    await waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
  });

  it('keeps the dialog open with the error on 409', async () => {
    setup(undefined, () => problem(409, 'INVALID_TRANSITION'));
    renderScreen(<CampaignDetailPage id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy campaign' }));
    expect(await screen.findByText(/Không thể chuyển/)).toBeTruthy();
    expect(document.querySelector('dialog[open]')).not.toBeNull();
  });

  it('shows the permission error on 403', async () => {
    setup(undefined, () => problem(403, 'PERMISSION_DENIED'));
    renderScreen(<CampaignDetailPage id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy' }));
    await userEvent.click(await screen.findByRole('button', { name: 'Hủy campaign' }));
    expect(await screen.findByText(/Bạn không có quyền/)).toBeTruthy();
  });

  it.each(['completed', 'cancelled'])('has no actions when %s', async (status) => {
    setup(() => json(detail({ status })));
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('heading', { level: 1 });
    for (const name of ['Hủy', 'Tạm dừng', 'Tiếp tục'])
      expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('shows 404, plan and permission states', async () => {
    setup(() => problem(404, 'NOT_FOUND'));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('404')).toBeTruthy();
    cleanup();
    setup(() => problem(403, 'CAMPAIGN_DISABLED'));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText(/chưa có tính năng Campaign/)).toBeTruthy();
    cleanup();
    setup(undefined, undefined, {
      ...ownerMe,
      isOwner: false,
      permissions: { 'chat.view': ALL },
    });
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText('403')).toBeTruthy();
  });

  it('shows the rejection reason only when rejected', async () => {
    setup(() => json(detail({ status: 'rejected', rejectionReason: 'Sai nội dung' })));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText(/Sai nội dung/)).toBeTruthy();
    cleanup();
    setup(() => json(detail({ rejectionReason: 'Sai nội dung' })));
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('heading', { level: 1 });
    expect(screen.queryByText(/Sai nội dung/)).toBeNull();
  });

  it('notes a missing rules snapshot', async () => {
    setup(() => json(detail({ rulesSnapshot: null })));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(await screen.findByText(/Chưa chụp quy tắc/)).toBeTruthy();
  });

  it('reloads on campaign.changed and keeps content out of URLs', async () => {
    const calls = setup();
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('heading', { level: 1 });
    captured();
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    for (const call of calls.filter((c) => c.path !== '/me'))
      expect(call.path.startsWith(`/campaigns/${ID}`)).toBe(true);
  });

  // US-CMP-26: the signed image link.
  const withImage = () => json(detail({ image: { mimeType: 'image/png', sizeBytes: 3 } }));
  const imagePath = `/campaigns/${ID}/image`;
  const imageApi = (link: () => Response) =>
    mockApi((c) => {
      if (c.path === '/me') return json(me);
      if (c.path === `/campaigns/${ID}`) return withImage();
      if (c.path === `/campaigns/${ID}/history`) return json(HISTORY);
      if (c.path === imagePath) return link();
      return undefined;
    });

  it('does not download the image again on campaign.changed', async () => {
    const calls = imageApi(() => json({ url: 'https://files.test/a.png' }));
    renderScreen(<CampaignDetailPage id={ID} />);
    await screen.findByRole('img', { name: 'Ảnh gửi kèm tin' });
    captured();
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    expect(calls.filter((c) => c.path === imagePath)).toHaveLength(1);
  });

  it('says so when the campaign has an image but its link fails', async () => {
    imageApi(() => problem(503, 'SERVICE_UNAVAILABLE'));
    renderScreen(<CampaignDetailPage id={ID} />);
    expect(
      await screen.findByText('Campaign có ảnh gửi kèm nhưng hiện chưa tải được ảnh.'),
    ).toBeTruthy();
  });

  it('route page rejects a non-uuid id', async () => {
    await expect(Page({ params: Promise.resolve({ id: 'nope' }) })).rejects.toThrow(
      'NEXT_NOT_FOUND',
    );
  });
});
