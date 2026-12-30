// @vitest-environment jsdom
// S6-12b: pause / resume from the campaign card. Buttons only show/hide; the server decides.
import { cleanup, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CampaignListPage } from '../components/campaign/campaign-list-page';
import type { Me } from '../lib/auth/use-me';
import { json, mockApi, ownerMe, problem, renderScreen, uid } from './helpers/api-harness';

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const me: Me = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'campaign.approve': ALL },
} as Me;

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/campaign',
  useSearchParams: () => new URLSearchParams(),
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
  useRealtimeSync: () => undefined,
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const campaign = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(100 + n),
  name: `Campaign ${n}`,
  kind: 'broadcast',
  status: 'running',
  version: 7,
  branchId: uid(2),
  pauseReason: null,
  pausedBy: null,
  editedSinceApproval: false,
  rulesSnapshot: null,
  recipientCounts: { pending: 0, queued: 0, sent: 0, unknown: 0, failed: 0, skipped: 0 },
  ...over,
});

function setup(
  items: unknown[],
  action: (path: string) => Response | Promise<Response> = () => json({}),
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/campaigns') return json({ items, nextCursor: null });
    if (c.method === 'POST') return action(c.path);
    return undefined;
  });
}
const posts = (calls: { method: string }[]) => calls.filter((c) => c.method === 'POST');
const lists = (calls: { path: string }[]) => calls.filter((c) => c.path === '/campaigns');

describe('campaign card actions', () => {
  it('says that resuming sends the unconfirmed recipients again first', async () => {
    const counts = { pending: 3, queued: 0, sent: 5, unknown: 2, failed: 0, skipped: 0 };
    setup([campaign(1, { status: 'auto_paused', recipientCounts: counts })]);
    renderScreen(<CampaignListPage me={me} />);
    expect(await screen.findByText(/được gửi lại trước/)).toBeTruthy();
  });

  it('says nothing about resending without unconfirmed recipients', async () => {
    setup([campaign(1, { status: 'auto_paused' })]);
    renderScreen(<CampaignListPage me={me} />);
    await screen.findByRole('button', { name: 'Tiếp tục' });
    expect(screen.queryByText(/được gửi lại trước/)).toBeNull();
  });

  it('pauses with the card version, then reloads the list', async () => {
    const calls = setup([campaign(1)]);
    renderScreen(<CampaignListPage me={me} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tạm dừng' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    const sent = posts(calls as never);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ path: `/campaigns/${uid(101)}/pause`, body: { version: 7 } });
  });

  it('sends one POST on a double click and marks the button busy', async () => {
    let release: () => void = () => undefined;
    const calls = setup([campaign(1)], () => new Promise((r) => (release = () => r(json({})))));
    renderScreen(<CampaignListPage me={me} />);
    const button = await screen.findByRole('button', { name: 'Tạm dừng' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    release();
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    expect(posts(calls)).toHaveLength(1);
  });

  it('resumes an auto-paused campaign', async () => {
    const calls = setup([campaign(1, { status: 'auto_paused', pauseReason: 'channel_down' })]);
    renderScreen(<CampaignListPage me={me} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tiếp tục' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]).toMatchObject({
      path: `/campaigns/${uid(101)}/resume`,
      body: { version: 7 },
    });
  });

  it.each([
    [409, 'VERSION_CONFLICT', /Campaign vừa được người khác thay đổi/],
    [409, 'INVALID_TRANSITION', /Không thể chuyển/],
    [403, 'PERMISSION_DENIED', /Bạn không có quyền/],
    [403, 'CAMPAIGN_DISABLED', /Gói hiện tại chưa có tính năng Campaign/],
    [404, 'NOT_FOUND', /không còn tồn tại/],
    [500, 'INTERNAL', /Chưa thực hiện được/],
  ])('shows %s %s', async (status, code, text) => {
    const calls = setup([campaign(1)], () => problem(status, code));
    renderScreen(<CampaignListPage me={me} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tạm dừng' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(text);
    await waitFor(() => expect(lists(calls).length).toBeGreaterThan(1));
  });

  it('keeps one card’s error off the other card', async () => {
    setup([campaign(1), campaign(2)], () => problem(500, 'INTERNAL'));
    renderScreen(<CampaignListPage me={me} />);
    const buttons = await screen.findAllByRole('button', { name: 'Tạm dừng' });
    await userEvent.click(buttons[0]!);
    await screen.findByRole('alert');
    expect(screen.getAllByRole('alert')).toHaveLength(1);
  });

  it('shows no cancel, approve or export button', async () => {
    setup([campaign(1)]);
    renderScreen(<CampaignListPage me={me} />);
    await screen.findByRole('button', { name: 'Tạm dừng' });
    expect(screen.queryByText(/Đã xem|Phản hồi|Đặt lịch/)).toBeNull();
    expect(screen.queryByRole('button', { name: /Hủy|Duyệt|Từ chối|Sửa|Xuất/ })).toBeNull();
  });
});
