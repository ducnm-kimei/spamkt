// @vitest-environment jsdom
// S6-13e: campaign wizard shell, steps 1 (type & sending place) and 2 (audience). No save yet.
import { cleanup, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/campaign/moi/page';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const Q1 = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'channel.view': ALL },
} as unknown as Me;
const ownerNoChannel = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL },
} as unknown as Me;
const manager = {
  ...managerMe,
  permissions: { ...managerMe.permissions, 'campaign.create': Q1, 'channel.view': Q1 },
} as unknown as Me;

const Q1_ACCOUNT = uid(10);
const health = {
  items: [
    {
      id: Q1_ACCOUNT,
      branchId: uid(2),
      branchName: 'Cơ sở Q1',
      displayName: 'Zalo Q1',
      sessionState: 'connected',
      drops24h: 0,
      lastConnectedAt: null,
      lastEventAt: null,
      lastProbeAt: null,
      statusChangedAt: '2026-11-20T03:00:00.000Z',
      statusReason: null,
      unconfirmed: false,
    },
  ],
  nextCursor: null,
  asOf: '2026-11-20T03:00:00.000Z',
};
const segment = (n: number, name: string, branchId: string | null) => ({
  id: uid(n),
  name,
  branchId,
  filter: {},
  filterVersion: 1,
  status: 'active',
  version: 1,
  createdAt: '2026-11-20T03:00:00.000Z',
  updatedAt: '2026-11-20T03:00:00.000Z',
});
const segments = {
  items: [
    segment(50, 'Khách Q1', uid(2)),
    segment(51, 'Khách Q3', uid(3)),
    segment(52, 'Khách VIP', null),
  ],
  nextCursor: null,
};
const preview = {
  total: 360,
  afterExclusions: 312,
  exclusions: [],
  notEvaluated: [],
  sample: null,
};

function setup() {
  return mockApi((c) => {
    if (c.path === '/channel-accounts/health') return json(health);
    if (c.path === '/segments' && c.method === 'GET') return json(segments);
    if (c.path === '/segments/preview' && c.method === 'POST') return json(preview);
    return undefined;
  });
}
const posts = (calls: Call[]) => calls.filter((c) => c.path === '/segments/preview');
const heading = (name: string) => screen.findByRole('heading', { level: 2, name });
const select = (label: string) => screen.findByLabelText<HTMLSelectElement>(label);
const next = () => userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));

async function toAudience() {
  await userEvent.type(screen.getByLabelText('Tên campaign'), 'Tri ân tháng 11');
  await userEvent.selectOptions(await select('Tài khoản Zalo gửi'), Q1_ACCOUNT);
  await next();
  await heading('Đối tượng');
}

describe('campaign wizard', () => {
  it('shows the six steps with step 1 current', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    expect(screen.getByRole('heading', { level: 1, name: 'Tạo campaign chăm sóc' })).toBeTruthy();
    const list = screen.getByRole('list', { name: 'Các bước tạo campaign' });
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      '1. Loại & nơi gửi',
      '2. Đối tượng',
      '3. Nội dung',
      '4. Lịch gửi',
      '5. Hàng rào an toàn',
      '6. Xác nhận',
    ]);
    expect(items[0]?.getAttribute('aria-current')).toBe('step');
    expect(items[1]?.getAttribute('aria-current')).toBeNull();
    expect(screen.getByText('Bước 1/6 · Loại & nơi gửi')).toBeTruthy();
  });

  it('offers broadcast only; the other kinds are coming soon', async () => {
    setup();
    const view = renderScreen(<CampaignWizard me={owner} />);
    expect((screen.getByRole('radio', { name: 'Broadcast' }) as HTMLInputElement).checked).toBe(
      true,
    );
    for (const name of ['Theo sự kiện · Sắp có', 'Drip · Sắp có', 'Tái kích hoạt · Sắp có']) {
      expect((screen.getByRole('radio', { name }) as HTMLInputElement).disabled).toBe(true);
    }
    expect(view.container.textContent).not.toMatch(/Đã xem|Phản hồi|Đặt lịch/);
  });

  it('keeps step 1 and shows the errors when Tiếp tục fails', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await select('Tài khoản Zalo gửi');
    await next();
    const alerts = screen.getAllByRole('alert').map((a) => a.textContent);
    expect(alerts).toContain('Tên campaign cần 1–120 ký tự.');
    expect(alerts).toContain('Chọn tài khoản Zalo gửi.');
    expect(screen.getByRole('heading', { level: 2, name: 'Loại & nơi gửi' })).toBeTruthy();
    expect(screen.getByLabelText('Tên campaign').getAttribute('aria-invalid')).toBe('true');
  });

  it('moves to step 2 on Enter and focuses its heading', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await userEvent.selectOptions(await select('Tài khoản Zalo gửi'), Q1_ACCOUNT);
    await userEvent.type(screen.getByLabelText('Tên campaign'), 'Tri ân{Enter}');
    const h2 = await heading('Đối tượng');
    expect(document.activeElement).toBe(h2);
    expect(screen.getByText('Bước 2/6 · Đối tượng')).toBeTruthy();
  });

  it('limits a branch manager to their branch', async () => {
    setup();
    renderScreen(<CampaignWizard me={manager} />);
    const branch = await select('Cơ sở');
    expect([...branch.options].map((o) => o.textContent)).toEqual(['Cơ sở Q1']);
  });

  it('points to the Zalo settings when the branch has no account', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await userEvent.selectOptions(await select('Cơ sở'), uid(3));
    expect(await screen.findByText('Cơ sở này chưa có tài khoản Zalo kết nối.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Kết nối Zalo' }).getAttribute('href')).toBe(
      '/cai-dat/kenh-zalo',
    );
  });

  it('asks for channel.view and reads no health without it', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={ownerNoChannel} />);
    expect(await screen.findByText('Cần quyền xem Kênh Zalo để chọn tài khoản gửi.')).toBeTruthy();
    await new Promise((r) => setTimeout(r, 20));
    expect(calls.filter((c) => c.path === '/channel-accounts/health')).toHaveLength(0);
  });

  it('lists the segments of the branch and the tenant-wide ones', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect(
      [...(await select('Segment')).options]
        .filter((o) => o.value !== '')
        .map((o) => o.textContent),
    ).toEqual(['Khách Q1', 'Khách VIP · Toàn spa']);
    expect(
      screen.getByRole('link', { name: 'Tạo segment mới (mở tab mới)' }).getAttribute('href'),
    ).toBe('/campaign/segment?sua=moi');
  });

  it('previews the chosen segment once from the chosen account', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    await screen.findByRole('option', { name: 'Khách Q1' });
    await userEvent.selectOptions(await select('Segment'), uid(50));
    expect(await screen.findByText('312 khách phù hợp sau loại trừ an toàn')).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.body).toEqual({ channelAccountId: Q1_ACCOUNT, segmentId: uid(50) });
  });

  it('resets account and segment when the branch changes', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    await screen.findByRole('option', { name: 'Khách Q1' });
    await userEvent.selectOptions(await select('Segment'), uid(50));
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    await userEvent.selectOptions(await select('Cơ sở'), uid(3));
    await userEvent.selectOptions(await select('Cơ sở'), uid(2));
    expect((await select('Tài khoản Zalo gửi')).value).toBe('');
    await userEvent.selectOptions(await select('Tài khoản Zalo gửi'), Q1_ACCOUNT);
    await next();
    await heading('Đối tượng');
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect((await select('Segment')).value).toBe('');
  });

  it('goes back to step 1 with the name kept and the heading focused', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    const h2 = await heading('Loại & nơi gửi');
    expect(document.activeElement).toBe(h2);
    expect((screen.getByLabelText('Tên campaign') as HTMLInputElement).value).toBe(
      'Tri ân tháng 11',
    );
  });

  it('has no Tiếp tục on step 2 while it is the last active step', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    expect(screen.queryByRole('button', { name: 'Tiếp tục' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Hủy' }).getAttribute('href')).toBe('/campaign');
  });

  it('shows 403 on the page without campaign.create', async () => {
    const me = {
      ...ownerMe,
      permissions: { ...ownerMe.permissions, 'campaign.approve': ALL },
    };
    mockApi((c) => (c.path === '/me' ? json(me) : undefined));
    renderScreen(<Page />);
    expect(await screen.findByText(/403/)).toBeTruthy();
  });
});
