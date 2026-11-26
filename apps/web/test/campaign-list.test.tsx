// @vitest-environment jsdom
// S6-12a: read-only campaign list. Display only; the server scopes the list and checks the plan.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignListPage } from '../components/campaign/campaign-list-page';
import Page from '../app/(main)/(app)/campaign/page';
import type { Me } from '../lib/auth/use-me';
import { json, mockApi, ownerMe, problem, renderScreen, roleOf, uid } from './helpers/api-harness';

const owner: Me = {
  ...ownerMe,
  memberships: [{ branch: null, role: { ...roleOf(30, 'Chủ sở hữu'), systemKey: 'owner' } }],
  permissions: {
    ...ownerMe.permissions,
    'campaign.create': { all: true, branchIds: [], assigned: false, own: false },
  },
};

let captured: () => void = () => undefined;
let params = new URLSearchParams();
const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/campaign',
  useSearchParams: () => params,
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
beforeEach(() => {
  params = new URLSearchParams();
  replace.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const counts = (over: Record<string, number> = {}) => ({
  pending: 0,
  queued: 0,
  sent: 0,
  failed: 0,
  skipped: 0,
  ...over,
});
const campaign = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(100 + n),
  name: `Campaign ${n}`,
  kind: 'broadcast',
  status: 'running',
  branchId: uid(2),
  pauseReason: null,
  rulesSnapshot: null,
  recipientCounts: counts(),
  ...over,
});
const FIRST = campaign(1, {
  recipientCounts: counts({ pending: 149, sent: 120, failed: 2, skipped: 41 }),
});
const SECOND = campaign(2, {
  status: 'auto_paused',
  pauseReason: 'error_rate',
  rulesSnapshot: { autoPauseErrorPct: 10 },
});
const setup = (
  list: (search: string) => Response = () => json({ items: [FIRST, SECOND], nextCursor: null }),
) =>
  mockApi((c) => {
    if (c.path === '/me') return json(ownerMe);
    if (c.path === '/campaigns') return list(c.search);
    return undefined;
  });
const lists = (calls: { path: string; search: string }[]) =>
  calls.filter((c) => c.path === '/campaigns');
const noForbidden = () => {
  expect(screen.queryByText(/Đã xem|Phản hồi|Đặt lịch/)).toBeNull();
  expect(screen.queryByRole('button', { name: /Tạo campaign/ })).toBeNull();
  expect(screen.queryByRole('link', { name: /xuất/i })).toBeNull();
};

describe('campaign list', () => {
  it('shows the campaign subtitle', async () => {
    setup();
    renderScreen(<CampaignListPage me={owner} />);
    expect(
      await screen.findByText('Những lời quan tâm được gửi đi một cách có trách nhiệm.'),
    ).toBeTruthy();
  });

  it('shows cards, counts, badges and the auto-pause strip', async () => {
    setup();
    renderScreen(<CampaignListPage me={owner} />);
    expect(await screen.findByText('Campaign 1')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(2);
    const card = within(
      screen
        .getByRole('heading', { level: 2, name: 'Campaign 1' })
        .closest<HTMLElement>('[data-slot="card"]')!,
    );
    expect(card.getByText('312 dự kiến')).toBeTruthy();
    expect(
      card
        .getAllByRole('term')
        .map((term) => [
          term.textContent,
          within(term.parentElement!).getByRole('definition').textContent,
        ]),
    ).toEqual([
      ['Đã gửi', '120'],
      ['Lỗi', '2'],
      ['Bỏ qua', '41'],
      ['Chờ', '149'],
    ]);
    expect(screen.getByText('Đang gửi', { selector: 'span' })).toBeTruthy();
    expect(screen.getAllByText('Tự tạm dừng').length).toBeGreaterThan(0);
    expect(screen.getByText(/Tỉ lệ lỗi vượt ngưỡng 10%/)).toBeTruthy();
    noForbidden();
  });

  it('shows all four zero counts and zero expected recipients', async () => {
    setup(() => json({ items: [campaign(1)], nextCursor: null }));
    renderScreen(<CampaignListPage me={owner} />);
    await screen.findByRole('heading', { level: 2, name: 'Campaign 1' });
    expect(screen.getAllByRole('definition').map((definition) => definition.textContent)).toEqual([
      '0',
      '0',
      '0',
      '0',
    ]);
    expect(screen.getByText('0 dự kiến')).toBeTruthy();
  });

  it('links each card to its detail page', async () => {
    setup();
    renderScreen(<CampaignListPage me={owner} />);
    await screen.findByText('Campaign 1');
    const links = screen.getAllByRole('link', { name: 'Xem chi tiết' });
    expect(links.map((l) => l.getAttribute('href'))).toEqual([
      `/campaign/${uid(101)}`,
      `/campaign/${uid(102)}`,
    ]);
  });

  it('keeps the coming-soon tabs inert', async () => {
    setup();
    renderScreen(<CampaignListPage me={owner} />);
    await screen.findByText('Campaign 1');
    for (const name of [/Theo sự kiện/, /Drip/, /Tái kích hoạt/]) {
      const tab = screen.getByRole('tab', { name });
      expect(tab.getAttribute('aria-disabled')).toBe('true');
      await userEvent.click(tab);
    }
    expect(replace).not.toHaveBeenCalled();
  });

  it('filters by status through the URL and the request', async () => {
    const calls = setup();
    renderScreen(<CampaignListPage me={owner} />);
    await screen.findByText('Campaign 1');
    await userEvent.selectOptions(screen.getByLabelText('Trạng thái'), 'running');
    expect(replace.mock.calls[0]![0]).toContain('trang-thai=running');
    params = new URLSearchParams('trang-thai=running');
    cleanup();
    renderScreen(<CampaignListPage me={owner} />);
    await waitFor(() =>
      expect(lists(calls).some((c) => c.search.includes('status=running'))).toBe(true),
    );
  });

  it('loads more with the cursor', async () => {
    const calls = setup((search) =>
      search.includes('cursor=c1')
        ? json({ items: [campaign(3)], nextCursor: null })
        : json({ items: [FIRST], nextCursor: 'c1' }),
    );
    renderScreen(<CampaignListPage me={owner} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByText('Campaign 3')).toBeTruthy();
    expect(screen.getByText('Campaign 1')).toBeTruthy();
    expect(lists(calls)[1]!.search).toContain('cursor=c1');
  });

  it('shows the plan notice without a retry on CAMPAIGN_DISABLED', async () => {
    setup(() => problem(403, 'CAMPAIGN_DISABLED'));
    renderScreen(<CampaignListPage me={owner} />);
    expect(await screen.findByText(/Gói hiện tại chưa có tính năng Campaign/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thử lại' })).toBeNull();
  });

  it('shows an alert and retries on 500', async () => {
    let fail = true;
    const calls = setup(() => {
      if (fail) return problem(500, 'INTERNAL');
      return json({ items: [FIRST], nextCursor: null });
    });
    renderScreen(<CampaignListPage me={owner} />);
    expect((await screen.findByRole('alert')).textContent).toContain('Không tải được');
    fail = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByText('Campaign 1')).toBeTruthy();
    expect(lists(calls)).toHaveLength(2);
  });

  it('shows the empty state', async () => {
    setup(() => json({ items: [], nextCursor: null }));
    renderScreen(<CampaignListPage me={owner} />);
    expect(await screen.findByText('Chưa có campaign')).toBeTruthy();
    noForbidden();
  });

  it('opens the wizard before the Segment action for campaign.create', async () => {
    setup();
    renderScreen(<CampaignListPage me={owner} />);
    await screen.findByText('Campaign 1');
    const create = screen.getByRole('link', { name: '+ Tạo campaign' });
    const segment = screen.getByRole('link', { name: 'Segment' });
    expect(create.getAttribute('href')).toBe('/campaign/moi');
    expect(create.compareDocumentPosition(segment) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('offers the first campaign link in the empty state', async () => {
    setup(() => json({ items: [], nextCursor: null }));
    renderScreen(<CampaignListPage me={owner} />);
    const create = await screen.findByRole('link', { name: 'Tạo campaign đầu tiên' });
    expect(create.getAttribute('href')).toBe('/campaign/moi');
  });

  it.each([false, true])('hides both create links for approval only (empty: %s)', async (empty) => {
    setup(() => json({ items: empty ? [] : [FIRST], nextCursor: null }));
    const approver: Me = {
      ...owner,
      permissions: { 'campaign.approve': owner.permissions['campaign.create']! },
    };
    renderScreen(<CampaignListPage me={approver} />);
    await screen.findByText(empty ? 'Chưa có campaign' : 'Campaign 1');
    expect(screen.queryByRole('link', { name: /Tạo campaign/ })).toBeNull();
  });

  it('reloads on campaign.changed', async () => {
    const calls = setup();
    renderScreen(<CampaignListPage me={owner} />);
    await screen.findByText('Campaign 1');
    captured();
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
  });

  it('renders a name as text and never puts it in a request URL', async () => {
    const calls = setup(() =>
      json({ items: [campaign(1, { name: '<b>x</b>' })], nextCursor: null }),
    );
    renderScreen(<CampaignListPage me={owner} />);
    expect(await screen.findByText('<b>x</b>')).toBeTruthy();
    expect(document.querySelector('h2 b')).toBeNull();
    expect(lists(calls).every((c) => !c.search.includes('x'))).toBe(true);
  });

  it('shows 403 on the page without a campaign permission', async () => {
    setup();
    const me = {
      ...ownerMe,
      permissions: { 'chat.view': ownerMe.permissions['user.manage' as never] },
    };
    mockApi((c) => (c.path === '/me' ? json(me) : undefined));
    renderScreen(<Page />);
    expect(await screen.findByText(/403/)).toBeTruthy();
    expect(screen.queryByText('Campaign chăm sóc')).toBeNull();
  });
});
