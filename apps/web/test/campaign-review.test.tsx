// @vitest-environment jsdom
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignDetailPage } from '../components/campaign/campaign-detail-page';
import { CampaignReview } from '../components/campaign/campaign-review';
import type { Me } from '../lib/auth/use-me';
import type { Campaign } from '../lib/campaign/model';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const ID = uid(41);
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const BRANCH = { ...ALL, all: false, branchIds: [uid(2)] };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'campaign.approve': ALL },
} as Me;
const manager = {
  ...managerMe,
  permissions: { 'campaign.create': BRANCH, 'campaign.approve': BRANCH },
} as Me;
const SETTINGS = {
  approvalRequired: true,
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
};
const detail = (over: Record<string, unknown> = {}) => ({
  id: ID,
  name: 'Tri ân tháng 12',
  kind: 'broadcast',
  status: 'pending_approval',
  version: 5,
  branchId: uid(2),
  createdBy: uid(9),
  template: 'Chào {ten_khach}',
  startsAt: '2026-12-01T02:30:00.000Z',
  pauseReason: null,
  pausedBy: null,
  rejectionReason: null,
  editedSinceApproval: false,
  rulesSnapshot: null,
  recipientCounts: { pending: 10, queued: 0, sent: 0, unknown: 0, failed: 0, skipped: 0 },
  ...over,
});

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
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

beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function setup({
  campaign = () => json(detail()),
  post = () => json({}),
  me = owner,
  settings = () => json(SETTINGS),
}: {
  campaign?: () => Response;
  post?: (call: Call) => Response | Promise<Response>;
  me?: Me;
  settings?: () => Response | Promise<Response>;
} = {}) {
  return mockApi((call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/tenant/campaign') return settings();
    if (call.path === `/campaigns/${ID}`) return campaign();
    if (call.path === `/campaigns/${ID}/history`) return json({ items: [] });
    if (call.method === 'POST') return post(call);
    return undefined;
  });
}
const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
const gets = (calls: Call[]) =>
  calls.filter((c) => c.method === 'GET' && c.path === `/campaigns/${ID}`);
const renderDetail = () => renderScreen(<CampaignDetailPage id={ID} />);
const ready = () => screen.findByRole('heading', { level: 1, name: 'Tri ân tháng 12' });
async function openDialog(action: 'Duyệt' | 'Từ chối', title: string) {
  await userEvent.click(await screen.findByRole('button', { name: action }));
  return screen.findByRole('dialog', { name: title });
}

describe('campaign review from detail', () => {
  it.each(['draft', 'rejected', 'paused', 'auto_paused'])(
    'links to the edit wizard for a %s campaign',
    async (status) => {
      setup({ campaign: () => json(detail({ status, startsAt: null })) });
      renderDetail();
      await ready();
      const edit = screen.getByRole('link', { name: 'Sửa' });
      expect(edit.getAttribute('href')).toBe(`/campaign/moi?sua=${ID}`);
      expect(edit.parentElement?.firstElementChild).toBe(edit);
      const note = screen.queryByText('Sửa campaign đang tạm dừng sẽ đưa campaign về Chờ duyệt.');
      expect(note !== null).toBe(status === 'paused' || status === 'auto_paused');
    },
  );

  it.each(['pending_approval', 'scheduled', 'running', 'completed', 'cancelled'])(
    'hides the edit link for a %s campaign',
    async (status) => {
      setup({ campaign: () => json(detail({ status })) });
      renderDetail();
      await ready();
      expect(screen.queryByRole('link', { name: 'Sửa' })).toBeNull();
    },
  );

  it.each([
    [manager, uid(3)],
    [{ ...manager, permissions: {} }, uid(2)],
  ] as const)('hides edit without create permission covering the branch: %#', (me, branchId) => {
    setup();
    renderScreen(
      <CampaignReview campaign={detail({ status: 'draft', branchId }) as Campaign} me={me} />,
    );
    expect(screen.queryByRole('link', { name: 'Sửa' })).toBeNull();
  });

  it('offers both decisions to an owner who did not create the pending campaign', async () => {
    setup();
    renderDetail();
    await ready();
    expect(screen.getByRole('button', { name: 'Duyệt' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Từ chối' })).toBeTruthy();
  });

  it('confirms approval, posts the version once, closes and refetches detail', async () => {
    let release: () => void = () => undefined;
    const calls = setup({
      post: () => new Promise<Response>((r) => (release = () => r(json({})))),
    });
    renderDetail();
    const dialog = await openDialog('Duyệt', 'Duyệt campaign?');
    expect(
      within(dialog).getByText(
        'Campaign sẽ được lên lịch gửi lúc 01/12 09:30. Các hàng rào an toàn vẫn áp dụng.',
      ),
    ).toBeTruthy();
    expect(posts(calls)).toHaveLength(0);
    expect(
      within(dialog)
        .getAllByRole('button')
        .slice(-2)
        .map((b) => b.textContent),
    ).toEqual(['Để sau', 'Duyệt']);
    const confirm = within(dialog).getByRole('button', { name: 'Duyệt' });
    await userEvent.dblClick(confirm);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(confirm.getAttribute('aria-disabled')).toBe('true');
    expect(posts(calls)[0]).toMatchObject({
      path: `/campaigns/${ID}/approve`,
      body: { version: 5 },
    });
    await act(async () => release());
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('validates whitespace reasons and links the error and counter', async () => {
    const calls = setup();
    renderDetail();
    const dialog = await openDialog('Từ chối', 'Từ chối campaign');
    const reason = within(dialog).getByLabelText('Lý do từ chối');
    expect(reason.getAttribute('maxlength')).toBe('500');
    expect(
      within(dialog)
        .getAllByRole('button')
        .slice(-2)
        .map((b) => b.textContent),
    ).toEqual(['Giữ lại', 'Từ chối']);
    await userEvent.type(reason, '   ');
    const counter = within(dialog).getByText('3/500');
    expect(reason.getAttribute('aria-describedby')?.split(' ')).toContain(counter.id);
    fireEvent.click(dialog);
    expect(dialog.hasAttribute('open')).toBe(true);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Từ chối' }));
    const error = within(dialog).getByRole('alert');
    expect(error.textContent).toContain('Nhập lý do từ chối.');
    expect(reason.getAttribute('aria-invalid')).toBe('true');
    expect(reason.getAttribute('aria-describedby')?.split(' ')).toContain(error.id);
    expect(document.activeElement).toBe(reason);
    expect(posts(calls)).toHaveLength(0);
  });

  it('trims the rejection reason, sends the version and closes on success', async () => {
    const calls = setup();
    renderDetail();
    const dialog = await openDialog('Từ chối', 'Từ chối campaign');
    await userEvent.type(within(dialog).getByLabelText('Lý do từ chối'), '  Sai giá  ');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Từ chối' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]).toMatchObject({
      path: `/campaigns/${ID}/reject`,
      body: { version: 5, reason: 'Sai giá' },
    });
    expect(gets(calls)).toHaveLength(2);
  });

  it.each([
    [403, 'CAMPAIGN_SELF_APPROVAL', 'Không thể tự duyệt campaign do chính bạn tạo.'],
    [409, 'VERSION_CONFLICT', 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.'],
    [403, 'PERMISSION_DENIED', 'Bạn không có quyền thực hiện thao tác này.'],
    [409, 'INVALID_TRANSITION', 'Không thể chuyển campaign sang trạng thái này.'],
    [422, 'OUTSIDE_SEND_WINDOW', 'Giờ bắt đầu nằm ngoài khung giờ gửi.'],
    [
      409,
      'CAMPAIGN_LIMIT_REACHED',
      'Đã đạt giới hạn: tối đa 5 campaign đang lên lịch hoặc đang gửi mỗi cơ sở, 5.000 người nhận mỗi campaign.',
    ],
  ] as const)('keeps approval open with the sentence for %s %s', async (status, code, text) => {
    const calls = setup({ post: () => problem(status, code) });
    renderDetail();
    const dialog = await openDialog('Duyệt', 'Duyệt campaign?');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Duyệt' }));
    expect((await within(dialog).findByRole('alert')).textContent).toBe(`! ${text}`);
    expect(dialog.hasAttribute('open')).toBe(true);
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
  });

  it('keeps a rejected request and its reason open when the API denies permission', async () => {
    setup({ post: () => problem(403, 'PERMISSION_DENIED') });
    renderDetail();
    const dialog = await openDialog('Từ chối', 'Từ chối campaign');
    const reason = within(dialog).getByLabelText<HTMLTextAreaElement>('Lý do từ chối');
    await userEvent.type(reason, 'Sai giá');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Từ chối' }));
    expect((await within(dialog).findByRole('alert')).textContent).toContain(
      'Bạn không có quyền thực hiện thao tác này.',
    );
    expect(reason.value).toBe('Sai giá');
    expect(dialog.hasAttribute('open')).toBe(true);
  });

  it('hides decisions from the creator even when they are the owner', async () => {
    setup({ campaign: () => json(detail({ createdBy: owner.user.id })) });
    renderDetail();
    await ready();
    for (const name of ['Duyệt', 'Từ chối'])
      expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('hides manager decisions and skips settings without permission', async () => {
    const calls = setup({ me: manager });
    renderDetail();
    await ready();
    for (const name of ['Duyệt', 'Từ chối'])
      expect(screen.queryByRole('button', { name })).toBeNull();
    expect(calls.some((c) => c.path === '/tenant/campaign')).toBe(false);
  });

  it('waits for known settings before offering a branch manager decisions', async () => {
    let release: () => void = () => undefined;
    const calls = setup({
      me: { ...manager, permissions: { ...manager.permissions, 'tenant.settings': ALL } },
      settings: () =>
        new Promise<Response>((r) => {
          release = () => r(json({ ...SETTINGS, approvalRequired: false }));
        }),
    });
    renderDetail();
    await ready();
    expect(screen.queryByRole('button', { name: 'Duyệt' })).toBeNull();
    await waitFor(() => expect(calls.some((c) => c.path === '/tenant/campaign')).toBe(true));
    await act(async () => release());
    expect(await screen.findByRole('button', { name: 'Duyệt' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Từ chối' })).toBeTruthy();
  });

  it.each(['draft', 'rejected'])(
    'offers submit and schedule for an owner with a %s start',
    async (status) => {
      const calls = setup({ campaign: () => json(detail({ status })) });
      renderDetail();
      await ready();
      expect(screen.getByRole('button', { name: 'Gửi duyệt' })).toBeTruthy();
      await userEvent.click(screen.getByRole('button', { name: 'Xác nhận lên lịch' }));
      await waitFor(() => expect(gets(calls)).toHaveLength(2));
      expect(posts(calls)).toHaveLength(1);
      expect(posts(calls)[0]).toMatchObject({
        path: `/campaigns/${ID}/schedule`,
        body: { version: 5 },
      });
    },
  );

  it('submits only once and blocks scheduling while the submit request is pending', async () => {
    let release: () => void = () => undefined;
    const calls = setup({
      campaign: () => json(detail({ status: 'draft' })),
      post: () => new Promise<Response>((r) => (release = () => r(json({})))),
    });
    renderDetail();
    const submit = await screen.findByRole('button', { name: 'Gửi duyệt' });
    await userEvent.dblClick(submit);
    const schedule = screen.getByRole('button', { name: 'Xác nhận lên lịch' });
    expect(submit.getAttribute('aria-disabled')).toBe('true');
    expect(schedule.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(schedule);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]).toMatchObject({
      path: `/campaigns/${ID}/submit`,
      body: { version: 5 },
    });
    await act(async () => release());
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
  });

  it('announces a schedule error outside a dialog', async () => {
    setup({
      campaign: () => json(detail({ status: 'draft' })),
      post: () => problem(422, 'OUTSIDE_SEND_WINDOW'),
    });
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: 'Xác nhận lên lịch' }));
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain('Giờ bắt đầu nằm ngoài khung giờ gửi.');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it.each(['draft', 'rejected'])(
    'requires a start before submitting or scheduling a %s',
    async (status) => {
      const calls = setup({ campaign: () => json(detail({ status, startsAt: null })) });
      renderDetail();
      expect(
        await screen.findByText('Campaign chưa có giờ bắt đầu, chưa gửi duyệt được.'),
      ).toBeTruthy();
      for (const name of ['Gửi duyệt', 'Xác nhận lên lịch'])
        expect(screen.queryByRole('button', { name })).toBeNull();
      expect(posts(calls)).toHaveLength(0);
    },
  );

  it('closes rejection on Escape without posting', async () => {
    const calls = setup();
    renderDetail();
    const dialog = await openDialog('Từ chối', 'Từ chối campaign');
    await userEvent.type(within(dialog).getByLabelText('Lý do từ chối'), 'Sai giá');
    await userEvent.keyboard('{Escape}');
    // jsdom has no native dialog default action; emulate the browser's cancel/close sequence.
    const cancelled = !fireEvent(dialog, new Event('cancel', { cancelable: true }));
    if (!cancelled) act(() => (dialog as HTMLDialogElement).close());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(posts(calls)).toHaveLength(0);
  });
});

describe('campaign review after detail changes', () => {
  const changedText = 'Campaign vừa thay đổi. Xem lại rồi thử lại.';
  const versionError = 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.';
  const decisions = [
    ['Duyệt', 'Duyệt campaign?', 'approve'],
    ['Từ chối', 'Từ chối campaign', 'reject'],
  ] as const;
  const reviewButtons = ['Duyệt', 'Từ chối', 'Gửi duyệt', 'Xác nhận lên lịch'];

  function renderWithRefetch() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<CampaignDetailPage id={ID} />, client);
    return () =>
      act(async () => {
        await client.invalidateQueries({ queryKey: ['campaigns', 'detail', ID] });
      });
  }

  it.each(decisions)('reviews the new version after stale %s', async (label, title, path) => {
    let current = detail();
    const calls = setup({ campaign: () => json(current) });
    const refetch = renderWithRefetch();
    let dialog = await openDialog(label, title);
    if (path === 'reject')
      await userEvent.type(within(dialog).getByLabelText('Lý do từ chối'), 'Lý do cũ');
    current = detail({ version: 6 });
    await refetch();
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const notice = await screen.findByText(changedText);
    expect(notice.closest('[role="status"]')).not.toBeNull();
    expect(posts(calls)).toHaveLength(0);

    dialog = await openDialog(label, title);
    expect(screen.queryByText(changedText)).toBeNull();
    if (path === 'reject') {
      const reason = within(dialog).getByLabelText<HTMLTextAreaElement>('Lý do từ chối');
      expect(reason.value).toBe('');
      await userEvent.type(reason, 'Lý do mới');
    }
    await userEvent.click(within(dialog).getByRole('button', { name: label }));
    await waitFor(() => expect(gets(calls)).toHaveLength(3));
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]).toMatchObject({
      path: `/campaigns/${ID}/${path}`,
      body: { version: 6, ...(path === 'reject' ? { reason: 'Lý do mới' } : {}) },
    });
  });

  it.each(decisions)('keeps the %s conflict after refetch', async (label, title, path) => {
    let current = detail();
    const calls = setup({
      campaign: () => json(current),
      post: () => {
        current = detail({ version: 6 });
        return problem(409, 'VERSION_CONFLICT');
      },
    });
    renderDetail();
    const dialog = await openDialog(label, title);
    if (path === 'reject')
      await userEvent.type(within(dialog).getByLabelText('Lý do từ chối'), 'Sai giá');
    await userEvent.click(within(dialog).getByRole('button', { name: label }));
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain(versionError);
    expect(notice.closest('dialog')).toBeNull();
    expect(screen.queryByText(changedText)).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]).toMatchObject({
      path: `/campaigns/${ID}/${path}`,
      body: { version: 5, ...(path === 'reject' ? { reason: 'Sai giá' } : {}) },
    });
  });

  it('preserves the rejection error when the refetched campaign is already scheduled', async () => {
    let current = detail();
    const calls = setup({
      campaign: () => json(current),
      post: () => {
        current = detail({ status: 'scheduled', version: 6 });
        return problem(409, 'INVALID_TRANSITION');
      },
    });
    renderDetail();
    const dialog = await openDialog('Từ chối', 'Từ chối campaign');
    await userEvent.type(within(dialog).getByLabelText('Lý do từ chối'), 'Sai giá');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Từ chối' }));
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain('Không thể chuyển campaign sang trạng thái này.');
    expect(notice.closest('dialog')).toBeNull();
    expect(screen.queryByText(changedText)).toBeNull();
    for (const name of reviewButtons) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(posts(calls)).toHaveLength(1);
  });

  it('preserves a manager submit error when their review buttons disappear', async () => {
    let current = detail({ status: 'draft', createdBy: manager.user.id });
    const calls = setup({
      me: manager,
      campaign: () => json(current),
      post: () => {
        current = detail({ status: 'pending_approval', version: 6, createdBy: manager.user.id });
        return problem(409, 'VERSION_CONFLICT');
      },
    });
    renderDetail();
    await userEvent.click(await screen.findByRole('button', { name: 'Gửi duyệt' }));
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    const notice = await screen.findByRole('alert');
    expect(notice.textContent).toContain(versionError);
    expect(notice.closest('dialog')).toBeNull();
    expect(screen.queryByText(changedText)).toBeNull();
    for (const name of reviewButtons) expect(screen.queryByRole('button', { name })).toBeNull();
    expect(posts(calls)).toHaveLength(1);
    expect(calls.some((call) => call.path === '/tenant/campaign')).toBe(false);
  });

  it.each(decisions)('allows the successful %s refetch', async (label, title, path) => {
    let current = detail();
    const calls = setup({
      campaign: () => json(current),
      post: () => {
        current = detail({
          status: path === 'approve' ? 'scheduled' : 'rejected',
          rejectionReason: path === 'reject' ? 'Sai giá' : null,
          version: 6,
        });
        return json(current);
      },
    });
    renderDetail();
    const dialog = await openDialog(label, title);
    if (path === 'reject')
      await userEvent.type(within(dialog).getByLabelText('Lý do từ chối'), 'Sai giá');
    await userEvent.click(within(dialog).getByRole('button', { name: label }));
    await waitFor(() => expect(gets(calls)).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.queryByText(changedText)).toBeNull();
    expect(posts(calls)).toHaveLength(1);
  });

  it('renders nothing and skips tenant settings for a running campaign', async () => {
    const calls = setup();
    renderScreen(
      <div data-testid="review">
        <CampaignReview campaign={detail({ status: 'running' }) as Campaign} me={owner} />
      </div>,
    );
    await act(async () => undefined);
    expect(screen.getByTestId('review').innerHTML).toBe('');
    expect(calls.some((call) => call.path === '/tenant/campaign')).toBe(false);
    expect(posts(calls)).toHaveLength(0);
  });
});
