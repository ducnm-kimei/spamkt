// @vitest-environment jsdom
// S6-13a: segment list with archive and restore. Buttons only show/hide; the server decides.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignListPage } from '../components/campaign/campaign-list-page';
import { SegmentListPage } from '../components/campaign/segment-list-page';
import type { Me } from '../lib/auth/use-me';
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

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'campaign.approve': ALL },
} as unknown as Me;
const manager = {
  ...managerMe,
  permissions: {
    ...managerMe.permissions,
    'campaign.create': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
} as unknown as Me;
const approver = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.approve': ALL },
} as unknown as Me;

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
vi.mock('@/lib/realtime/realtime-provider', async (original) => ({
  ...(await original<object>()),
  useRealtimeSync: () => undefined,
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

const segment = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(100 + n),
  name: `Segment ${n}`,
  branchId: uid(2),
  status: 'active',
  version: 4,
  filter: {},
  filterVersion: 1,
  createdAt: '2026-11-20T03:00:00.000Z',
  updatedAt: '2026-11-21T03:00:00.000Z',
  ...over,
});

function setup(
  items: unknown[],
  patch: (call: Call) => Response | Promise<Response> = () => json(segment(1)),
  list: () => Response = () => json({ items, nextCursor: null }),
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(owner);
    if (c.path === '/campaigns') return json({ items: [], nextCursor: null });
    if (c.path === '/segments' && c.method === 'GET') return list();
    if (c.method === 'PATCH') return patch(c);
    return undefined;
  });
}
const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');
const lists = (calls: Call[]) => calls.filter((c) => c.path === '/segments');
// The card button comes first; the dialog's confirm has the same label.
async function openArchive() {
  const [button] = await screen.findAllByRole('button', { name: 'Lưu trữ', hidden: true });
  await userEvent.click(button as HTMLElement);
  await waitFor(() => expect(document.querySelector('dialog[open]')).not.toBeNull());
  return document.querySelector('dialog[open]') as HTMLElement;
}
const rowOf = (name: string) => screen.getByText(name).closest('li') as HTMLElement;

describe('segment list', () => {
  it('shows active segments with their scope', async () => {
    const calls = setup([segment(1, { branchId: null }), segment(2)]);
    renderScreen(<SegmentListPage me={owner} />);
    expect(await screen.findByText('Segment 1')).toBeTruthy();
    expect(screen.getAllByRole('heading', { level: 2 })).toHaveLength(2);
    expect(screen.getByText(/^Toàn spa · Cập nhật/)).toBeTruthy();
    expect(screen.getByText(/^Cơ sở Q1 · Cập nhật/)).toBeTruthy();
    expect(lists(calls)[0]?.search).toContain('status=active');
    expect(screen.getByRole('link', { name: /Campaign/ }).getAttribute('href')).toBe('/campaign');
  });

  it('lists archived segments on the archive tab', async () => {
    params = new URLSearchParams('trang-thai=luu-tru');
    const calls = setup([segment(1, { status: 'archived' })]);
    renderScreen(<SegmentListPage me={owner} />);
    expect(await screen.findByRole('button', { name: 'Khôi phục' })).toBeTruthy();
    expect(lists(calls)[0]?.search).toContain('status=archived');
    await userEvent.click(screen.getByRole('tab', { name: 'Đang dùng' }));
    expect(replace).toHaveBeenCalledWith('/campaign/segment', { scroll: false });
  });

  it('archives after confirming, then reloads the list', async () => {
    const calls = setup([segment(1)]);
    renderScreen(<SegmentListPage me={owner} />);
    const dialog = await openArchive();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0]).toMatchObject({
      path: `/segments/${uid(101)}`,
      body: { version: 4, status: 'archived' },
    });
  });

  it('keeps the dialog open with the sentence when the segment is in use', async () => {
    setup([segment(1)], () => problem(409, 'SEGMENT_IN_USE'));
    renderScreen(<SegmentListPage me={owner} />);
    const dialog = await openArchive();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu trữ' }));
    expect(await within(dialog).findByText('Segment đang được campaign sử dụng.')).toBeTruthy();
    expect(document.querySelector('dialog[open]')).toBe(dialog);
  });

  it('sends one PATCH on a double click of restore', async () => {
    params = new URLSearchParams('trang-thai=luu-tru');
    let release: () => void = () => undefined;
    const calls = setup(
      [segment(1, { status: 'archived' })],
      () => new Promise((r) => (release = () => r(json(segment(1))))),
    );
    renderScreen(<SegmentListPage me={owner} />);
    const button = await screen.findByRole('button', { name: 'Khôi phục' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(button.getAttribute('aria-disabled')).toBe('true');
    release();
    await waitFor(() => expect(lists(calls)).toHaveLength(2));
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0]?.body).toEqual({ version: 4, status: 'active' });
  });

  it('shows the restore error as an alert', async () => {
    params = new URLSearchParams('trang-thai=luu-tru');
    setup([segment(1, { status: 'archived' })], () => problem(409, 'SEGMENT_NAME_TAKEN'));
    renderScreen(<SegmentListPage me={owner} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Khôi phục' }));
    expect((await screen.findByRole('alert')).textContent).toMatch(
      'Đã có segment đang dùng với tên này.',
    );
  });

  it('hides archive on a tenant-wide segment for a branch manager', async () => {
    setup([segment(1, { branchId: null }), segment(2)]);
    renderScreen(<SegmentListPage me={manager} />);
    await screen.findByText('Segment 1');
    expect(within(rowOf('Segment 1')).queryAllByRole('button', { hidden: true })).toHaveLength(0);
    expect(
      within(rowOf('Segment 2')).getAllByRole('button', { name: 'Lưu trữ', hidden: true }).length,
    ).toBeGreaterThan(0);
  });

  it('offers edit only on rows the manager may change', async () => {
    setup([segment(1, { branchId: null }), segment(2)]);
    renderScreen(<SegmentListPage me={manager} />);
    await screen.findByText('Segment 1');
    expect(within(rowOf('Segment 1')).queryByRole('link', { name: 'Sửa' })).toBeNull();
    expect(within(rowOf('Segment 2')).getByRole('link', { name: 'Sửa' }).getAttribute('href')).toBe(
      `/campaign/segment?sua=${uid(102)}`,
    );
    expect(screen.getByRole('link', { name: '+ Segment mới' }).getAttribute('href')).toBe(
      '/campaign/segment?sua=moi',
    );
  });

  it('opens the editor below the list from ?sua=moi', async () => {
    params = new URLSearchParams('sua=moi');
    setup([segment(1)]);
    renderScreen(<SegmentListPage me={owner} />);
    expect(await screen.findByRole('heading', { level: 2, name: 'Segment mới' })).toBeTruthy();
    expect(await screen.findByLabelText('Tên segment')).toBeTruthy();
  });

  it('hides the new button without campaign.create', async () => {
    setup([]);
    renderScreen(<SegmentListPage me={approver} />);
    await screen.findByText('Chưa có segment');
    expect(screen.queryByRole('link', { name: '+ Segment mới' })).toBeNull();
  });

  it('shows the empty state', async () => {
    setup([]);
    renderScreen(<SegmentListPage me={owner} />);
    expect(await screen.findByText('Chưa có segment')).toBeTruthy();
  });

  it('shows the plan notice when campaigns are disabled', async () => {
    setup([], undefined, () => problem(403, 'CAMPAIGN_DISABLED'));
    renderScreen(<SegmentListPage me={owner} />);
    expect(await screen.findByText(/Gói hiện tại chưa có tính năng Campaign/)).toBeTruthy();
  });
});

describe('segment link on /campaign', () => {
  it('is hidden without campaign.create', async () => {
    setup([]);
    renderScreen(<CampaignListPage me={approver} />);
    await screen.findByText('Chưa có campaign');
    expect(screen.queryByRole('link', { name: 'Segment' })).toBeNull();
  });

  it('links to the segment list for the owner', async () => {
    setup([]);
    renderScreen(<CampaignListPage me={owner} />);
    const link = await screen.findByRole('link', { name: 'Segment' });
    expect(link.getAttribute('href')).toBe('/campaign/segment');
  });
});
