// @vitest-environment jsdom
// S6-13e/f: campaign wizard, steps 1 (type & sending place) to 4 (schedule) and Lưu nháp.
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/campaign/moi/page';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import type { Me } from '../lib/auth/use-me';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  problem,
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
  vi.useRealTimers();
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

async function toContent() {
  await toAudience();
  await screen.findByRole('option', { name: 'Khách Q1' });
  await userEvent.selectOptions(await select('Segment'), uid(50));
  await next();
  await heading('Nội dung');
}
const textarea = () => screen.getByLabelText<HTMLTextAreaElement>('Nội dung tin nhắn');
const fill = (text: string) => fireEvent.change(textarea(), { target: { value: text } });
async function toSchedule() {
  await toContent();
  fill('Chào {ten_khach}');
  await next();
  await heading('Lịch gửi');
}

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

  it('has no Tiếp tục on step 4 while it is the last active step', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toSchedule();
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

const SETTINGS = {
  approvalRequired: true,
  autoPauseErrorPct: 5,
  maxPerCustomer7d: 2,
  sendWindowStart: '09:00',
  sendWindowEnd: '17:00',
  unfriendedLimit: { perDay: 20 },
};
const CAMPAIGN_ID = uid(70);
const dto = (version: number, template: string) => ({
  id: CAMPAIGN_ID,
  version,
  name: 'Tri ân tháng 11',
  branchId: uid(2),
  channelAccountId: Q1_ACCOUNT,
  segmentId: uid(50),
  template,
  startsAt: null,
  status: 'draft',
  kind: 'broadcast',
});

function setupSave(post?: () => Response) {
  return mockApi((c) => {
    if (c.path === '/channel-accounts/health') return json(health);
    if (c.path === '/segments' && c.method === 'GET') return json(segments);
    if (c.path === '/segments/preview')
      return json({ ...preview, sample: [{ id: uid(60), name: 'Ngọc Anh', phone: null }] });
    if (c.path === '/tenant/campaign') return json(SETTINGS);
    if (c.path === '/campaigns' && c.method === 'POST')
      return (
        post?.() ??
        json({ ...dto(1, String(c.body.template)), startsAt: c.body.startsAt ?? null }, 201)
      );
    if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'PATCH')
      return json(dto(2, String(c.body.template)));
    return undefined;
  });
}
const saves = (calls: Call[]) => calls.filter((c) => c.path.startsWith('/campaigns'));
const saveButton = () => screen.getByRole('button', { name: 'Lưu nháp' });
const timeValues = (s: HTMLSelectElement) =>
  [...s.options].map((o) => o.value).filter((v) => v !== '');

describe('campaign wizard: content, schedule and draft', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
  });

  it('inserts a variable at the caret and gives the focus back', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào ');
    textarea().setSelectionRange(5, 5);
    await userEvent.click(screen.getByRole('button', { name: 'Chèn tên khách' }));
    expect(textarea().value).toBe('Chào {ten_khach}');
    expect(document.activeElement).toBe(textarea());
    expect(textarea().selectionStart).toBe(16);
    expect(screen.getByText(/^16\/1\.?000 ký tự$/)).toBeTruthy();
  });

  it('previews the message with the sample name and the branch', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach} tại {co_so}');
    expect(screen.getByText('Chào Ngọc Anh tại Cơ sở Q1')).toBeTruthy();
    expect(screen.getByText('Campaign hiện chỉ gửi chữ, chưa gửi ảnh.')).toBeTruthy();
  });

  it('never renders the template as HTML and names the allowed variables', async () => {
    setupSave();
    const view = renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('<b>x</b> {ten}');
    expect(screen.getByText('Nhập nội dung hợp lệ để xem trước.')).toBeTruthy();
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain(
      'Chỉ dùng các biến {ten_khach}, {co_so}, {link_dat_lich}.',
    );
    expect(view.container.querySelector('b')).toBeNull();
  });

  it('rejects a template over 1000 characters', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('a'.repeat(1001));
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain(
      'Nội dung tối đa 1.000 ký tự.',
    );
  });

  it('shows the empty-template error after a failed Tiếp tục', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    await next();
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain(
      'Nhập nội dung tin nhắn.',
    );
    expect(screen.getByRole('heading', { level: 2, name: 'Nội dung' })).toBeTruthy();
  });

  it('offers start times inside the spa send window for the owner', async () => {
    const calls = setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toSchedule();
    await screen.findByRole('option', { name: '16:30' });
    const options = timeValues(await select('Giờ bắt đầu (giờ Việt Nam)'));
    expect(options[0]).toBe('09:00');
    expect(options.at(-1)).toBe('16:30');
    expect(options).toHaveLength(16);
    expect(calls.filter((c) => c.path === '/tenant/campaign').length).toBeGreaterThan(0);
    expect(screen.getByText(/Tin chỉ được đưa vào hàng đợi trong khung 09:00–17:00/)).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Ngày bắt đầu').min).toBe('2026-12-01');
  });

  it('uses the default window without tenant.settings and reads no settings', async () => {
    const calls = setupSave();
    renderScreen(<CampaignWizard me={manager} />);
    await toSchedule();
    const options = timeValues(await select('Giờ bắt đầu (giờ Việt Nam)'));
    expect(options[0]).toBe('08:00');
    expect(options.at(-1)).toBe('19:30');
    expect(
      screen.getByText('Khung giờ của spa có thể hẹp hơn; giờ ngoài khung sẽ bị từ chối.'),
    ).toBeTruthy();
    expect(calls.filter((c) => c.path === '/tenant/campaign')).toHaveLength(0);
  });

  it('asks for a time once a date is chosen', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toSchedule();
    fireEvent.change(screen.getByLabelText('Ngày bắt đầu'), { target: { value: '2026-12-01' } });
    expect(screen.getAllByRole('alert').map((a) => a.textContent)).toContain(
      'Chọn ngày và giờ bắt đầu.',
    );
  });

  it('keeps Lưu nháp disabled until the template is valid', async () => {
    const calls = setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    expect(saveButton().getAttribute('aria-disabled')).toBe('true');
    const hint = saveButton().getAttribute('aria-describedby');
    expect(hint && document.getElementById(hint)?.textContent).toBe(
      'Cần tên, cơ sở, Zalo, segment và nội dung để lưu nháp.',
    );
    await userEvent.click(saveButton());
    expect(saves(calls)).toHaveLength(0);
  });

  it('creates the draft once, patches only the changes, then sends nothing', async () => {
    const calls = setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.dblClick(saveButton());
    expect(await screen.findByText('Đã lưu nháp.')).toBeTruthy();
    expect(saves(calls)).toHaveLength(1);
    expect(saves(calls)[0]).toMatchObject({
      method: 'POST',
      body: {
        name: 'Tri ân tháng 11',
        branchId: uid(2),
        channelAccountId: Q1_ACCOUNT,
        segmentId: uid(50),
        template: 'Chào {ten_khach}',
        startsAt: null,
        kind: 'broadcast',
      },
    });
    expect(screen.getByRole('link', { name: 'Xem campaign' }).getAttribute('href')).toBe(
      `/campaign/${CAMPAIGN_ID}`,
    );

    fill('Chào {ten_khach}!');
    await userEvent.click(saveButton());
    await vi.waitFor(() => expect(saves(calls)).toHaveLength(2));
    expect(saves(calls)[1]).toMatchObject({
      method: 'PATCH',
      path: `/campaigns/${CAMPAIGN_ID}`,
      body: { version: 1, template: 'Chào {ten_khach}!' },
    });
    expect(Object.keys(saves(calls)[1]!.body).sort()).toEqual(['template', 'version']);
    expect(await screen.findByText('Đã lưu nháp.')).toBeTruthy();

    await userEvent.click(saveButton());
    expect(await screen.findByText('Đã lưu nháp.')).toBeTruthy();
    expect(saves(calls)).toHaveLength(2);
  });

  it('locks the branch and the account after the first save', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    await userEvent.click(screen.getByRole('button', { name: '1. Loại & nơi gửi' }));
    await heading('Loại & nơi gửi');
    expect(screen.getByText('Không đổi được cơ sở và tài khoản Zalo sau khi đã lưu.')).toBeTruthy();
    expect(screen.queryByLabelText('Cơ sở')).toBeNull();
    expect(screen.queryByLabelText('Tài khoản Zalo gửi')).toBeNull();
    expect(screen.getByText('Zalo Q1')).toBeTruthy();
    expect(screen.getByLabelText('Tên campaign')).toBeTruthy();
  });

  it.each([
    [422, 'TEMPLATE_INVALID', 'Nội dung có biến không hợp lệ hoặc quá dài.'],
    [
      409,
      'CAMPAIGN_LIMIT_REACHED',
      'Đã đạt giới hạn: tối đa 5 campaign đang lên lịch hoặc đang gửi mỗi cơ sở, 5.000 người nhận mỗi campaign.',
    ],
    [
      422,
      'CAMPAIGN_CHANNEL_UNAVAILABLE',
      'Tài khoản Zalo chưa kết nối hoặc không thuộc cơ sở này.',
    ],
  ])('shows the error sentence for %i %s', async (status, code, text) => {
    setupSave(() => problem(status, code));
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    expect((await screen.findByText(text)).closest('[role="alert"]')).toBeTruthy();
    expect(screen.queryByText('Đã lưu nháp.')).toBeNull();
  });

  it('keeps the saved start time when the typed one becomes invalid', async () => {
    const calls = setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toSchedule();
    fireEvent.change(screen.getByLabelText('Ngày bắt đầu'), { target: { value: '2026-12-02' } });
    await screen.findByRole('option', { name: '10:00' });
    await userEvent.selectOptions(await select('Giờ bắt đầu (giờ Việt Nam)'), '10:00');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    expect(saves(calls)[0]?.body.startsAt).toBe('2026-12-02T03:00:00.000Z');

    fireEvent.change(screen.getByLabelText('Ngày bắt đầu'), { target: { value: '2026-11-30' } });
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    expect(saves(calls)).toHaveLength(1);
  });

  it('clears the saved notice once the draft is edited', async () => {
    setupSave();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    fill('Chào {ten_khach}!');
    expect(screen.queryByText('Đã lưu nháp.')).toBeNull();
  });

  it('locks the branch and the account while the first save is in flight', async () => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    mockApi((c) => {
      if (c.path === '/channel-accounts/health') return json(health);
      if (c.path === '/segments' && c.method === 'GET') return json(segments);
      if (c.path === '/segments/preview') return json(preview);
      if (c.path === '/tenant/campaign') return json(SETTINGS);
      if (c.path === '/campaigns' && c.method === 'POST') return pending;
      return undefined;
    });
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    await userEvent.click(screen.getByRole('button', { name: '1. Loại & nơi gửi' }));
    await heading('Loại & nơi gửi');
    expect(screen.queryByLabelText('Cơ sở')).toBeNull();
    expect(screen.queryByLabelText('Tài khoản Zalo gửi')).toBeNull();
    release(json(dto(1, 'Chào {ten_khach}'), 201));
    await screen.findByText('Đã lưu nháp.');
  });

  it('reloads the server copy after a conflict and does not overwrite it', async () => {
    let patches = 0;
    const calls = mockApi((c) => {
      if (c.path === '/channel-accounts/health') return json(health);
      if (c.path === '/segments' && c.method === 'GET') return json(segments);
      if (c.path === '/segments/preview') return json(preview);
      if (c.path === '/tenant/campaign') return json(SETTINGS);
      if (c.path === '/campaigns' && c.method === 'POST')
        return json(dto(1, String(c.body.template)), 201);
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'GET')
        return json({ ...dto(2, 'Chào {ten_khach}'), name: 'Server name' });
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'PATCH') {
        patches += 1;
        return patches === 1
          ? problem(409, 'VERSION_CONFLICT')
          : json(dto(Number(c.body.version) + 1, String(c.body.template)));
      }
      return undefined;
    });
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    fill('Chào {ten_khach}!');
    await userEvent.click(saveButton());
    const conflict = 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.';
    expect(await screen.findByText(conflict)).toBeTruthy();
    await vi.waitFor(() => expect(textarea().value).toBe('Chào {ten_khach}'));
    expect(screen.getByText(conflict)).toBeTruthy();
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: '1. Loại & nơi gửi' }));
    await heading('Loại & nơi gửi');
    expect(screen.getByLabelText<HTMLInputElement>('Tên campaign').value).toBe('Server name');
  });

  it('keeps what the user typed during the conflict reload and keeps the old version', async () => {
    let release: (r: Response) => void = () => undefined;
    const pendingGet = new Promise<Response>((r) => {
      release = r;
    });
    const calls = mockApi((c) => {
      if (c.path === '/channel-accounts/health') return json(health);
      if (c.path === '/segments' && c.method === 'GET') return json(segments);
      if (c.path === '/segments/preview') return json(preview);
      if (c.path === '/tenant/campaign') return json(SETTINGS);
      if (c.path === '/campaigns' && c.method === 'POST')
        return json(dto(1, String(c.body.template)), 201);
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'GET') return pendingGet;
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'PATCH')
        return problem(409, 'VERSION_CONFLICT');
      return undefined;
    });
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    fill('Chào {ten_khach}!');
    await userEvent.click(saveButton());
    const conflict = 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.';
    await screen.findByText(conflict);
    await userEvent.click(screen.getByRole('button', { name: '1. Loại & nơi gửi' }));
    await heading('Loại & nơi gửi');
    const name = screen.getByLabelText<HTMLInputElement>('Tên campaign');
    await userEvent.type(name, ' (mới)');
    await act(async () => {
      release(json({ ...dto(2, 'Chào {ten_khach}'), name: 'Server name' }));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.getByLabelText<HTMLInputElement>('Tên campaign').value).toBe(
      'Tri ân tháng 11 (mới)',
    );
    expect(screen.getByText(conflict)).toBeTruthy();
    // The draft still holds the stale template, so the saved copy must keep the old version:
    // the next Lưu nháp hits 409 again instead of overwriting the colleague's change.
    await userEvent.click(saveButton());
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(2));
    const last = calls.filter((c) => c.method === 'PATCH')[1];
    expect(last?.body.version).toBe(1);
    expect(last?.body.template).toBe('Chào {ten_khach}!');
    expect(await screen.findByText(conflict)).toBeTruthy();
  });

  it('does not report saved when the draft changed while the save was in flight', async () => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    const calls = mockApi((c) => {
      if (c.path === '/channel-accounts/health') return json(health);
      if (c.path === '/segments' && c.method === 'GET') return json(segments);
      if (c.path === '/segments/preview') return json(preview);
      if (c.path === '/tenant/campaign') return json(SETTINGS);
      if (c.path === '/campaigns' && c.method === 'POST') return pending;
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'PATCH')
        return json(dto(2, String(c.body.template)));
      return undefined;
    });
    renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    fill('Chào {ten_khach}!');
    await act(async () => {
      release(json(dto(1, 'Chào {ten_khach}'), 201));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(screen.queryByText('Đã lưu nháp.')).toBeNull();
    await userEvent.click(saveButton());
    await vi.waitFor(() => expect(calls.filter((c) => c.method === 'PATCH')).toHaveLength(1));
    const patched = calls.filter((c) => c.method === 'PATCH');
    expect(patched[0]?.body).toMatchObject({ version: 1, template: 'Chào {ten_khach}!' });
    expect(await screen.findByText('Đã lưu nháp.')).toBeTruthy();
  });
});
