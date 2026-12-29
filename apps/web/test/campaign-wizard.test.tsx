// @vitest-environment jsdom
// S6-13e/f/g: campaign wizard, draft persistence and submit/schedule confirmation.
import { ENABLED_CONTINUOUS_TRIGGERS } from '@spamkt/shared';
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/campaign/moi/page';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import { WizardStepConfirm } from '../components/campaign/wizard-step-confirm';
import type { Me } from '../lib/auth/use-me';
import { TRIGGERS_BY_KIND } from '../lib/campaign/continuous';
import type { Campaign } from '../lib/campaign/model';
import { CAMPAIGNS_KEY } from '../lib/campaign/queries';
import { CAMPAIGN_SETTINGS_KEY } from '../lib/campaign/settings';
import * as wizardModel from '../lib/campaign/wizard';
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

const push = vi.fn();
let search = '';
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push }),
  useSearchParams: () => new URLSearchParams(search),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
beforeEach(() => {
  search = '';
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
});
afterEach(() => {
  cleanup();
  push.mockClear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const Q1 = { all: false, branchIds: [uid(2)], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: {
    ...ownerMe.permissions,
    'campaign.create': ALL,
    'campaign.approve': ALL,
    'channel.view': ALL,
  },
} as unknown as Me;
const ownerNoChannel = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL },
} as unknown as Me;
const manager = {
  ...managerMe,
  permissions: {
    ...managerMe.permissions,
    'campaign.create': Q1,
    'campaign.approve': Q1,
    'channel.view': Q1,
  },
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
const next = async () => {
  vi.advanceTimersByTime(500);
  await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
  // Deliberate navigation allows time to read each step. Rapid taps are tested without this helper.
  vi.advanceTimersByTime(500);
};

async function toContent() {
  await toAudience();
  await screen.findByRole('option', { name: 'Khách Q1' });
  await userEvent.selectOptions(await select('Nhóm khách'), uid(50));
  await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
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
      '5. Xác nhận',
    ]);
    expect(items[0]?.getAttribute('aria-current')).toBe('step');
    expect(items[1]?.getAttribute('aria-current')).toBeNull();
    expect(screen.getByText('Bước 1/5 · Loại & nơi gửi')).toBeTruthy();
  });

  it('previews again with the chosen audience options and lists them for confirmation', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    await screen.findByRole('option', { name: 'Khách Q1' });
    await userEvent.selectOptions(await select('Nhóm khách'), uid(50));
    await screen.findByText('312 khách phù hợp sau loại trừ an toàn');
    const box = screen.getByRole<HTMLInputElement>('checkbox', { name: /^Chưa có hội thoại/ });
    expect(box.checked).toBe(false);
    expect(posts(calls)).toHaveLength(1);
    await userEvent.click(box);
    await vi.waitFor(() => expect(posts(calls)).toHaveLength(2));
    expect(posts(calls)[1]?.body).toMatchObject({
      audienceOptions: {
        messageFirst: true,
        includeOpenConversations: false,
        includeRecentContacts: false,
        lookupUnknown: false,
      },
    });
  });

  it('defaults to broadcast and enables continuous kinds with an available producer', async () => {
    setup();
    const view = renderScreen(<CampaignWizard me={owner} />);
    expect((screen.getByRole('radio', { name: 'Gửi một lần' }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect(screen.getByRole<HTMLInputElement>('radio', { name: 'Gửi một lần' }).disabled).toBe(
      false,
    );
    for (const [kind, label] of [
      ['event', 'Theo sự kiện'],
      ['drip', 'Chuỗi tin'],
      ['reactivation', 'Tái kích hoạt'],
    ] as const) {
      const available = TRIGGERS_BY_KIND[kind].some((trigger) =>
        ENABLED_CONTINUOUS_TRIGGERS.includes(trigger),
      );
      const name = available ? label : `${label} · Sắp có`;
      expect(screen.getByRole<HTMLInputElement>('radio', { name }).disabled).toBe(!available);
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
    expect(screen.getByText('Bước 2/5 · Đối tượng')).toBeTruthy();
  });

  async function toAudienceStep() {
    await userEvent.selectOptions(await select('Tài khoản Zalo gửi'), Q1_ACCOUNT);
    await userEvent.type(screen.getByLabelText('Tên campaign'), 'Tri ân{Enter}');
    await heading('Đối tượng');
  }

  it('creates the ready-made audience segment once when the branch has none', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/channel-accounts/health') return json(health);
      if (c.path === '/segments' && c.method === 'GET') return json(segments);
      if (c.path === '/segments' && c.method === 'POST')
        return json(segment(60, 'Khách VIP', uid(2)), 201);
      return undefined;
    });
    renderScreen(<CampaignWizard me={owner} />);
    await toAudienceStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Khách VIP' }));
    await vi.waitFor(() =>
      expect(
        calls.filter((c) => c.path === '/segments' && c.method === 'POST').map((c) => c.body),
      ).toEqual([
        {
          name: 'Khách VIP',
          branchId: uid(2),
          filterVersion: 1,
          filter: { tiers: ['vip'] },
        },
      ]),
    );
  });

  it('reuses the branch segment of a ready-made audience instead of creating one', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/channel-accounts/health') return json(health);
      if (c.path === '/segments' && c.method === 'GET')
        return json({ items: [segment(61, 'Tất cả khách', uid(2))], nextCursor: null });
      return undefined;
    });
    renderScreen(<CampaignWizard me={owner} />);
    await toAudienceStep();
    await userEvent.click(await screen.findByRole('button', { name: 'Tất cả khách' }));
    expect(
      (await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Nhóm khách' })).value,
    ).toBe(uid(61));
    expect(calls.filter((c) => c.path === '/segments' && c.method === 'POST')).toHaveLength(0);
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
      [...(await select('Nhóm khách')).options]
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
    await userEvent.selectOptions(await select('Nhóm khách'), uid(50));
    expect(await screen.findByText('312 khách phù hợp sau loại trừ an toàn')).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.body).toEqual({ channelAccountId: Q1_ACCOUNT, segmentId: uid(50) });
  });

  it('resets account and segment when the branch changes', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toAudience();
    await screen.findByRole('option', { name: 'Khách Q1' });
    await userEvent.selectOptions(await select('Nhóm khách'), uid(50));
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    await userEvent.selectOptions(await select('Cơ sở'), uid(3));
    await userEvent.selectOptions(await select('Cơ sở'), uid(2));
    expect((await select('Tài khoản Zalo gửi')).value).toBe('');
    await userEvent.selectOptions(await select('Tài khoản Zalo gửi'), Q1_ACCOUNT);
    await next();
    await heading('Đối tượng');
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect((await select('Nhóm khách')).value).toBe('');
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

  it('continues from step 4 now that the final two steps are active', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toSchedule();
    expect(screen.getByRole('button', { name: 'Tiếp tục' })).toBeTruthy();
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
  channelAccountIds: [Q1_ACCOUNT],
  segmentId: uid(50),
  template,
  startsAt: null,
  status: 'draft',
  kind: 'broadcast',
});

// S35-01d: the list name carries the customer code; the message preview must not.
const CODED_SAMPLE = {
  id: uid(60),
  name: 'KH4688 - Ngọc Anh',
  greetingName: 'Ngọc Anh',
  phone: null,
};

function setupSave(post?: () => Response) {
  return mockApi((c) => {
    if (c.path === '/channel-accounts/health') return json(health);
    if (c.path === '/segments' && c.method === 'GET') return json(segments);
    if (c.path === '/segments/preview') return json({ ...preview, sample: [CODED_SAMPLE] });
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
    expect(screen.queryByText(/KH4688/)).toBeNull();
    expect(screen.getByLabelText('Ảnh gửi kèm (không bắt buộc)')).toBeTruthy();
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

const STARTS_AT = '2026-12-02T02:00:00.000Z';
const GUARD_SETTINGS = { ...SETTINGS, maxPerCustomer7d: 1, autoPauseErrorPct: 8 };
const DRAFT_KEPT = 'Bản nháp đã được lưu, bạn có thể mở lại để sửa.';
const CONFLICT = 'Dữ liệu vừa thay đổi ở nơi khác. Tải lại rồi thử lại.';
const confirmButton = (name = 'Gửi duyệt') => screen.getByRole('button', { name });

function setupConfirm(
  route?: (c: Call) => Response | Promise<Response> | undefined,
  settings = GUARD_SETTINGS,
) {
  let stored = { ...dto(1, 'Chào {ten_khach}'), startsAt: STARTS_AT };
  return mockApi((c) => {
    const overridden = route?.(c);
    if (overridden !== undefined) return overridden;
    if (c.path === '/channel-accounts/health') return json(health);
    if (c.path === '/segments' && c.method === 'GET') return json(segments);
    if (c.path === '/segments/preview') return json({ ...preview, sample: [CODED_SAMPLE] });
    if (c.path === '/tenant/campaign') return json(settings);
    if (c.path === '/campaigns' && c.method === 'POST') {
      stored = { ...stored, ...c.body };
      return json(stored, 201);
    }
    if (c.path === `/campaigns/${CAMPAIGN_ID}`) {
      if (c.method === 'PATCH') stored = { ...stored, ...c.body, version: stored.version + 1 };
      return json(stored);
    }
    if (c.path.endsWith('/submit') || c.path.endsWith('/schedule'))
      return json({ ...stored, version: stored.version + 1 });
    return undefined;
  });
}

async function fillSchedule() {
  fireEvent.change(screen.getByLabelText('Ngày bắt đầu'), { target: { value: '2026-12-02' } });
  await userEvent.selectOptions(await select('Giờ bắt đầu (giờ Việt Nam)'), '09:00');
}
async function toGuardrails() {
  await toSchedule();
  await fillSchedule();
  await next();
  await heading('Xác nhận');
}
async function toConfirm() {
  await toGuardrails();
}

describe('campaign wizard: guardrails and confirmation', () => {
  it('lists the spa guardrails without checkboxes for the owner', async () => {
    setupConfirm();
    renderScreen(<CampaignWizard me={owner} />);
    await toGuardrails();
    expect(screen.getByText('Gửi trong khung 09:00–17:00')).toBeTruthy();
    expect(screen.getByText('Tối đa 1 tin mỗi khách trong 7 ngày')).toBeTruthy();
    expect(screen.getByText('Tự tạm dừng khi lỗi hoặc không rõ kết quả vượt 8%')).toBeTruthy();
    expect(screen.getByText(/các tin cách nhau ít nhất 2 giây/)).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(screen.queryByText(/Đây là mức tối đa của nền tảng/)).toBeNull();
  });

  it('lists the default rules without reading settings for a manager', async () => {
    const calls = setupConfirm();
    renderScreen(<CampaignWizard me={manager} />);
    await toGuardrails();
    expect(screen.getByText('Gửi trong khung 08:00–20:00')).toBeTruthy();
    expect(screen.getByText('Tối đa 2 tin mỗi khách trong 7 ngày')).toBeTruthy();
    expect(screen.getByText(/Đây là mức tối đa của nền tảng/)).toBeTruthy();
    expect(screen.queryAllByRole('checkbox')).toHaveLength(0);
    expect(calls.filter((c) => c.path === '/tenant/campaign')).toHaveLength(0);
  });

  it('uses default rules when the settings request fails', async () => {
    setupConfirm((c) => (c.path === '/tenant/campaign' ? problem(500, 'INTERNAL') : undefined));
    renderScreen(<CampaignWizard me={owner} />);
    await toGuardrails();
    expect(screen.getByText('Gửi trong khung 08:00–20:00')).toBeTruthy();
    expect(screen.getByText(/Đây là mức tối đa của nền tảng/)).toBeTruthy();
  });

  it.each([
    ['owner', owner, GUARD_SETTINGS, 'Xác nhận lên lịch', 'schedule'],
    ['manager', manager, GUARD_SETTINGS, 'Gửi duyệt', 'submit'],
    [
      'manager without required approval',
      { ...manager, permissions: { ...manager.permissions, 'tenant.settings': ALL } },
      { ...GUARD_SETTINGS, approvalRequired: false },
      'Xác nhận lên lịch',
      'schedule',
    ],
  ] as const)('persists then confirms as %s', async (_role, me, settings, button, action) => {
    const calls = setupConfirm(undefined, settings);
    renderScreen(<CampaignWizard me={me} />);
    await toConfirm();
    expect(screen.queryByRole('button', { name: 'Tiếp tục' })).toBeNull();
    expect(saveButton()).toBeTruthy();
    await userEvent.click(confirmButton(button));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
    expect(saves(calls).map((c) => [c.method, c.path])).toEqual([
      ['POST', '/campaigns'],
      ['POST', `/campaigns/${CAMPAIGN_ID}/${action}`],
    ]);
    expect(saves(calls)[0]?.body.startsAt).toBe(STARTS_AT);
    expect(saves(calls)[1]?.body).toEqual({ version: 1 });
  });

  it('summarizes labels, preview count, local start and a text-only message', async () => {
    const calls = setupConfirm();
    const view = renderScreen(<CampaignWizard me={owner} />);
    await toContent();
    fill('<b>Chào</b> {ten_khach} tại {co_so}');
    await next();
    await fillSchedule();
    await next();
    await heading('Xác nhận');
    const definitions = screen.getAllByRole('definition');
    const entries = screen
      .getAllByRole('term')
      .map((term, i) => [term.textContent, definitions[i]?.textContent]);
    expect(entries).toEqual([
      ['Tên', 'Tri ân tháng 11'],
      ['Loại', 'Gửi một lần'],
      ['Cơ sở', 'Cơ sở Q1'],
      ['Zalo gửi', 'Zalo Q1'],
      ['Segment', 'Khách Q1'],
      ['Số khách xem trước', '312 khách'],
      ['Bắt đầu', '02/12 09:00'],
    ]);
    expect(screen.getByText('<b>Chào</b> Ngọc Anh tại Cơ sở Q1')).toBeTruthy();
    expect(view.container.querySelector('b')).toBeNull();
    expect(view.container.textContent).not.toMatch(/Đã xem|Phản hồi|Đặt lịch/);
    expect(
      screen.getByText(
        'Tin chat tay luôn được gửi trước tin campaign. Số khách lúc gửi có thể khác số xem trước.',
      ),
    ).toBeTruthy();
    expect(saves(calls)).toHaveLength(0);
    expect(
      calls.some((c) => /^\/segments\/[^/]+$/.test(c.path) && c.path !== '/segments/preview'),
    ).toBe(false);
  });

  it('drops the previous segment preview when the new segment preview fails', async () => {
    const calls = setupConfirm((c) =>
      c.path === '/segments/preview' && c.body.segmentId === uid(52)
        ? problem(422, 'CAMPAIGN_SEGMENT_UNAVAILABLE')
        : undefined,
    );
    renderScreen(<CampaignWizard me={manager} />);
    await toSchedule();
    await userEvent.click(screen.getByRole('button', { name: '2. Đối tượng' }));
    await userEvent.selectOptions(await select('Nhóm khách'), uid(52));
    await screen.findByText('Segment đã lưu trữ, chọn segment khác.');
    await next();
    await heading('Nội dung');
    expect(screen.getByText('Chào Quý khách')).toBeTruthy();
    expect(screen.queryByText(/Ngọc Anh/)).toBeNull();
    await next();
    await fillSchedule();
    await next();
    await heading('Xác nhận');
    const definitions = screen.getAllByRole('definition');
    expect(definitions[4]?.textContent).toBe('Khách VIP');
    expect(definitions[5]?.textContent).toBe('—');
    expect(screen.getByText('Chào Quý khách')).toBeTruthy();
    expect(screen.queryByText(/Ngọc Anh/)).toBeNull();
    expect(saves(calls)).toHaveLength(0);
  });

  it('drops the previous segment preview after a conflict reload changes the segment', async () => {
    setupConfirm((c) => {
      if (c.path.endsWith('/submit')) return problem(409, 'VERSION_CONFLICT');
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'GET')
        return json({ ...dto(7, 'Chào {ten_khach}'), segmentId: uid(52), startsAt: STARTS_AT });
      return undefined;
    });
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    expect(screen.getByText('Chào Ngọc Anh')).toBeTruthy();
    expect(screen.queryByText(/Chào KH4688/)).toBeNull();
    await userEvent.click(confirmButton());
    await screen.findByText('Khách VIP');
    expect(screen.getAllByRole('definition')[5]?.textContent).toBe('—');
    expect(screen.getByText('Chào Quý khách')).toBeTruthy();
    expect(screen.queryByText(/Ngọc Anh/)).toBeNull();
  });

  it('reads cached segment pages and hides the account without channel.view', () => {
    const calls = setupConfirm();
    const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
    function SeededSegments({ children }: { children: ReactNode }) {
      // SignedIn establishes the session (and clears the cache) before this wrapper renders.
      useState(() =>
        client.setQueryData(['segments', 'list', 'active'], {
          pages: [
            { items: [], nextCursor: 'next' },
            { items: [segment(50, 'Cached segment', uid(2))], nextCursor: null },
          ],
          pageParams: [undefined, 'next'],
        }),
      );
      return children;
    }
    renderScreen(
      <SeededSegments>
        <WizardStepConfirm
          me={ownerNoChannel}
          draft={{ ...wizardModel.emptyWizardDraft(uid(90)), segmentId: uid(50) }}
          preview={null}
          startsAt={null}
          message={null}
        />
      </SeededSegments>,
      client,
    );
    expect(screen.getAllByRole('definition').map((item) => item.textContent)).toEqual([
      '',
      'Gửi một lần',
      '—',
      '—',
      'Cached segment',
      '—',
      '—',
    ]);
    expect(calls).toHaveLength(0);
  });

  it.each([false, true])(
    'keeps the draft after an action error and retries (edited: %s)',
    async (edited) => {
      let attempts = 0;
      const calls = setupConfirm((c) => {
        if (c.path.endsWith('/submit') && ++attempts === 1)
          return problem(422, 'OUTSIDE_SEND_WINDOW');
        return undefined;
      });
      renderScreen(<CampaignWizard me={manager} />);
      await toConfirm();
      await userEvent.click(confirmButton());
      expect(
        (await screen.findByText('Giờ bắt đầu nằm ngoài khung giờ gửi.')).closest('[role="alert"]'),
      ).toBeTruthy();
      expect(screen.getByText(DRAFT_KEPT)).toBeTruthy();
      expect(screen.getByRole('link', { name: 'Xem campaign' }).getAttribute('href')).toBe(
        `/campaign/${CAMPAIGN_ID}`,
      );
      expect(push).not.toHaveBeenCalled();
      if (edited) {
        await userEvent.click(screen.getByRole('button', { name: '3. Nội dung' }));
        fill('Chào {ten_khach}!');
        await next();
        await next();
      }
      await userEvent.click(confirmButton());
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(saves(calls).map((c) => c.method)).toEqual(
        edited ? ['POST', 'POST', 'PATCH', 'POST'] : ['POST', 'POST', 'POST'],
      );
      expect(calls.filter((c) => c.path === '/campaigns' && c.method === 'POST')).toHaveLength(1);
      expect(saves(calls).at(-1)?.body).toEqual({ version: edited ? 2 : 1 });
      if (edited)
        expect(saves(calls)[2]?.body).toEqual({ version: 1, template: 'Chào {ten_khach}!' });
    },
  );

  it.each([
    [
      409,
      'CAMPAIGN_LIMIT_REACHED',
      'Đã đạt giới hạn: tối đa 5 campaign đang lên lịch hoặc đang gửi mỗi cơ sở, 5.000 người nhận mỗi campaign.',
    ],
    [422, 'CAMPAIGN_SEGMENT_UNAVAILABLE', 'Segment đã lưu trữ, chọn segment khác.'],
    [409, 'VERSION_CONFLICT', CONFLICT],
  ] as const)('shows the exact action error for %i %s', async (status, code, text) => {
    setupConfirm((c) => (c.path.endsWith('/submit') ? problem(status, code) : undefined));
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await userEvent.click(confirmButton());
    expect((await screen.findByText(text)).closest('[role="alert"]')).toBeTruthy();
    expect(screen.getByText(DRAFT_KEPT)).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });

  it.each(['submit', 'schedule'])(
    'reloads once after a %s conflict and waits for another click',
    async (action) => {
      let attempts = 0;
      const calls = setupConfirm((c) => {
        if (c.path.endsWith(`/${action}`) && ++attempts === 1)
          return problem(409, 'VERSION_CONFLICT');
        if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'GET')
          return json({ ...dto(7, 'Server content'), name: 'Server name', startsAt: STARTS_AT });
        return undefined;
      });
      renderScreen(<CampaignWizard me={action === 'submit' ? manager : owner} />);
      await toConfirm();
      const button = action === 'submit' ? 'Gửi duyệt' : 'Xác nhận lên lịch';
      await userEvent.click(confirmButton(button));
      await screen.findByText('Server name');
      expect(screen.getByText('Server content')).toBeTruthy();
      expect(screen.getByText(CONFLICT)).toBeTruthy();
      expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST', 'GET']);
      expect(push).not.toHaveBeenCalled();
      await userEvent.click(confirmButton(button));
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(saves(calls).at(-1)?.body).toEqual({ version: 7 });
      expect(calls.filter((c) => c.path.endsWith(`/${action}`))).toHaveLength(2);
      expect(
        calls.filter((c) => c.method === 'GET' && c.path.startsWith('/campaigns/')),
      ).toHaveLength(1);
    },
  );

  it('does not chain the action after a PATCH conflict while confirming', async () => {
    const calls = setupConfirm((c) => {
      if (c.method === 'PATCH') return problem(409, 'VERSION_CONFLICT');
      if (c.path === `/campaigns/${CAMPAIGN_ID}` && c.method === 'GET')
        return json({ ...dto(4, 'New server content'), startsAt: STARTS_AT });
      return undefined;
    });
    renderScreen(<CampaignWizard me={manager} />);
    await toContent();
    fill('Chào {ten_khach}');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    fill('Changed content');
    await next();
    await fillSchedule();
    await next();
    await userEvent.click(confirmButton());
    await screen.findByText('New server content');
    expect(screen.getByText(CONFLICT)).toBeTruthy();
    expect(calls.filter((c) => c.path.endsWith('/submit'))).toHaveLength(0);
    await userEvent.click(confirmButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
    expect(saves(calls).at(-1)?.body).toEqual({ version: 4 });
  });

  it('returns to the first invalid step before persisting a jumped confirmation', async () => {
    const calls = setupConfirm();
    renderScreen(<CampaignWizard me={manager} />);
    await toSchedule();
    // Simulate a jump with a previously valid field cleared; schedule validation still passes.
    const reducer = wizardModel.wizardReducer;
    vi.spyOn(wizardModel, 'wizardReducer').mockImplementation((state, action) => ({
      ...reducer(state, action),
      name: '',
    }));
    await fillSchedule();
    await next();
    await userEvent.click(confirmButton());
    await heading('Loại & nơi gửi');
    expect(
      screen.getByText('Tên campaign cần 1–120 ký tự.').closest('[role="alert"]'),
    ).toBeTruthy();
    expect(saves(calls)).toHaveLength(0);
  });

  it.each(['past', 'outside window'])(
    'returns to schedule when the start becomes %s at confirmation',
    async (reason) => {
      const calls = setupConfirm();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      renderScreen(<CampaignWizard me={owner} />, client);
      await toConfirm();
      if (reason === 'past') vi.setSystemTime(new Date('2026-12-03T01:00:00Z'));
      else
        await act(async () => {
          client.setQueryData(CAMPAIGN_SETTINGS_KEY, {
            ...GUARD_SETTINGS,
            sendWindowStart: '10:00',
          });
        });
      await userEvent.click(confirmButton('Xác nhận lên lịch'));
      await heading('Lịch gửi');
      const error =
        reason === 'past'
          ? 'Giờ bắt đầu phải sau thời điểm hiện tại.'
          : 'Giờ bắt đầu nằm ngoài khung giờ gửi.';
      expect(screen.getByText(error).closest('[role="alert"]')).toBeTruthy();
      expect(saves(calls)).toHaveLength(0);
    },
  );

  it.each(['draft', 'confirm'])('shares the saving lock while %s is in flight', async (first) => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    const calls = setupConfirm((c) =>
      c.path === '/campaigns' && c.method === 'POST' ? pending : undefined,
    );
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await userEvent.click(first === 'draft' ? saveButton() : confirmButton());
    expect(saveButton().getAttribute('aria-disabled')).toBe('true');
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(first === 'draft' ? confirmButton() : saveButton());
    await userEvent.click(confirmButton());
    expect(saves(calls)).toHaveLength(1);
    release(json({ ...dto(1, 'Chào {ten_khach}'), startsAt: STARTS_AT }, 201));
    if (first === 'draft') {
      await screen.findByText('Đã lưu nháp.');
      expect(calls.filter((c) => c.path.endsWith('/submit'))).toHaveLength(0);
    } else await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
  });

  it('reaches confirmation with Tab and sends one flow on Enter', async () => {
    const calls = setupConfirm();
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    expect(document.activeElement).toBe(await heading('Xác nhận'));
    for (let i = 0; i < 6 && document.activeElement !== confirmButton(); i += 1)
      await userEvent.tab();
    expect(document.activeElement).toBe(confirmButton());
    await userEvent.keyboard('{Enter}');
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST']);
  });

  it.each(['click', 'keyboard'])(
    'ignores confirm for 500 ms after entering the step, then accepts %s',
    async (input) => {
      const calls = setupConfirm();
      renderScreen(<CampaignWizard me={manager} />);
      await toGuardrails();
      await heading('Xác nhận');
      fireEvent.click(confirmButton(), { detail: 1 });
      vi.advanceTimersByTime(499);
      fireEvent.submit(confirmButton().closest('form')!);
      expect(saves(calls)).toHaveLength(0);
      expect(push).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      if (input === 'click') await userEvent.click(confirmButton());
      else {
        confirmButton().focus();
        await userEvent.keyboard('{Enter}');
      }
      await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
      expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST']);
    },
  );

  it('allows saving a draft immediately after entering confirmation', async () => {
    const calls = setupConfirm();
    renderScreen(<CampaignWizard me={manager} />);
    await toGuardrails();
    await heading('Xác nhận');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    expect(saves(calls).map((c) => [c.method, c.path])).toEqual([['POST', '/campaigns']]);
    expect(push).not.toHaveBeenCalled();
  });

  it('ignores a follow-up confirm click with detail 2, then accepts a single click', async () => {
    const calls = setupConfirm();
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await act(async () => {
      fireEvent.click(confirmButton(), { detail: 2 });
    });
    expect(saves(calls)).toHaveLength(0);
    expect(push).not.toHaveBeenCalled();
    await userEvent.click(confirmButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST']);
  });

  it('keeps confirmation locked after success until navigation on a double click', async () => {
    const calls = setupConfirm();
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await userEvent.dblClick(confirmButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST']);
    expect(confirmButton().getAttribute('aria-disabled')).toBe('true');
  });

  it.each(['submit', 'schedule'])(
    'locks previous steps while /%s is pending, then navigates on success',
    async (action) => {
      let release: (r: Response) => void = () => undefined;
      const pending = new Promise<Response>((r) => {
        release = r;
      });
      const calls = setupConfirm((c) => (c.path.endsWith(`/${action}`) ? pending : undefined));
      renderScreen(<CampaignWizard me={action === 'submit' ? manager : owner} />);
      await toConfirm();
      await userEvent.click(confirmButton(action === 'submit' ? 'Gửi duyệt' : 'Xác nhận lên lịch'));
      await vi.waitFor(() =>
        expect(calls.filter((c) => c.path.endsWith(`/${action}`))).toHaveLength(1),
      );
      const back = screen.getByRole('button', { name: 'Quay lại' });
      const content = screen.getByRole('button', { name: '3. Nội dung' });
      await userEvent.click(back);
      await userEvent.click(content);
      expect(screen.getByRole('heading', { level: 2, name: 'Xác nhận' })).toBeTruthy();
      expect(back.getAttribute('aria-disabled')).toBe('true');
      expect(back.hasAttribute('disabled')).toBe(false);
      expect(content.getAttribute('aria-disabled')).toBe('true');
      expect(push).not.toHaveBeenCalled();
      release(json({ ...dto(2, 'Chào {ten_khach}'), status: 'scheduled', startsAt: STARTS_AT }));
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(push).toHaveBeenCalledTimes(1);
      expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST']);
    },
  );

  it('unlocks previous steps after a failed confirmation', async () => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    const calls = setupConfirm((c) => (c.path.endsWith('/submit') ? pending : undefined));
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await userEvent.click(confirmButton());
    await vi.waitFor(() => expect(calls.filter((c) => c.path.endsWith('/submit'))).toHaveLength(1));
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Xác nhận' })).toBeTruthy();
    release(problem(422, 'OUTSIDE_SEND_WINDOW'));
    await screen.findByText('Giờ bắt đầu nằm ngoài khung giờ gửi.');
    const back = screen.getByRole('button', { name: 'Quay lại' });
    await vi.waitFor(() => expect(back.getAttribute('aria-disabled')).not.toBe('true'));
    await userEvent.click(back);
    await heading('Lịch gửi');
    await userEvent.click(screen.getByRole('button', { name: '3. Nội dung' }));
    await heading('Nội dung');
    expect(push).not.toHaveBeenCalled();
  });

  it('locks previous steps while confirmation persists the draft', async () => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    const calls = setupConfirm((c) =>
      c.path === '/campaigns' && c.method === 'POST' ? pending : undefined,
    );
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await userEvent.click(confirmButton());
    await userEvent.click(screen.getByRole('button', { name: 'Quay lại' }));
    await userEvent.click(screen.getByRole('button', { name: '3. Nội dung' }));
    expect(screen.getByRole('heading', { level: 2, name: 'Xác nhận' })).toBeTruthy();
    release(json({ ...dto(1, 'Chào {ten_khach}'), startsAt: STARTS_AT }, 201));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
    expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'POST']);
  });

  it('does not confirm old content if the user edits while a draft save is in flight', async () => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((r) => {
      release = r;
    });
    const calls = setupConfirm((c) =>
      c.path === '/campaigns' && c.method === 'POST' ? pending : undefined,
    );
    renderScreen(<CampaignWizard me={manager} />);
    await toConfirm();
    await userEvent.click(saveButton());
    await userEvent.click(screen.getByRole('button', { name: '3. Nội dung' }));
    fill('New visible content');
    await act(async () => {
      release(json({ ...dto(1, 'Chào {ten_khach}'), startsAt: STARTS_AT }, 201));
      await new Promise((r) => setTimeout(r, 50));
    });
    expect(saves(calls).map((c) => c.method)).toEqual(['POST']);
    expect(textarea().value).toBe('New visible content');
    await next();
    await next();
    await userEvent.click(confirmButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(saves(calls).map((c) => c.method)).toEqual(['POST', 'PATCH', 'POST']);
    expect(saves(calls)[1]?.body).toEqual({ version: 1, template: 'New visible content' });
    expect(saves(calls)[2]?.body).toEqual({ version: 2 });
  });
});

const editCampaign = (status: Campaign['status'] = 'draft'): Campaign => ({
  ...dto(5, 'Chào {ten_khach}'),
  kind: 'broadcast',
  status,
  startsAt: STARTS_AT,
  createdBy: manager.user.id,
  createdAt: '2026-11-20T03:00:00.000Z',
  updatedAt: '2026-11-20T03:00:00.000Z',
  approvedAt: null,
  approvedBy: null,
  cancelledAt: null,
  completedAt: null,
  pausedAt: null,
  pausedBy: null,
  pauseReason: null,
  rejectionReason: null,
  editedSinceApproval: false,
  filterSnapshot: null,
  filterVersion: null,
  rulesSnapshot: null,
  recipientCounts: { pending: 0, queued: 0, sent: 0, unknown: 0, failed: 0, skipped: 0 },
});

function setupEdit(
  initial = editCampaign(),
  route?: (c: Call) => Response | Promise<Response> | undefined,
  me = manager,
) {
  search = `sua=${initial.id}`;
  let stored = initial;
  return setupConfirm((c) => {
    const overridden = route?.(c);
    if (overridden !== undefined) return overridden;
    if (c.path === '/me') return json(me);
    if (c.path === `/campaigns/${initial.id}`) {
      if (c.method === 'PATCH') {
        stored = {
          ...stored,
          ...c.body,
          version: stored.version + 1,
          status:
            stored.status === 'paused' || stored.status === 'auto_paused'
              ? 'pending_approval'
              : stored.status,
        };
      }
      return json(stored);
    }
    if (c.path.endsWith('/submit') || c.path.endsWith('/schedule'))
      return json({ ...stored, version: stored.version + 1 });
    return undefined;
  });
}
const campaignWrites = (calls: Call[]) => saves(calls).filter((c) => c.method !== 'GET');
async function editedContent() {
  await screen.findByRole('heading', { level: 1, name: 'Sửa campaign' });
  await next();
  await heading('Đối tượng');
  await screen.findByRole('option', { name: 'Khách Q1' });
  await next();
  await heading('Nội dung');
}
async function editedConfirm(template?: string) {
  await editedContent();
  if (template !== undefined) fill(template);
  await next();
  await heading('Lịch gửi');
  expect(screen.getByLabelText<HTMLInputElement>('Ngày bắt đầu').value).toBe('2026-12-02');
  expect((await select('Giờ bắt đầu (giờ Việt Nam)')).value).toBe('09:00');
  await next();
  await heading('Xác nhận');
}

describe('campaign wizard: edit', () => {
  it('prefills the route and locks the sending branch and account from the start', async () => {
    const calls = setupEdit();
    renderScreen(<Page />);
    await screen.findByRole('heading', { level: 1, name: 'Sửa campaign' });
    expect(screen.getByLabelText<HTMLInputElement>('Tên campaign').value).toBe('Tri ân tháng 11');
    expect(screen.queryByLabelText('Cơ sở')).toBeNull();
    expect(screen.queryByLabelText('Tài khoản Zalo gửi')).toBeNull();
    expect(screen.getByText('Không đổi được cơ sở và tài khoản Zalo sau khi đã lưu.')).toBeTruthy();
    expect(screen.getByRole('link', { name: '← Campaign' }).getAttribute('href')).toBe(
      `/campaign/${CAMPAIGN_ID}`,
    );
    expect(screen.getByRole('link', { name: 'Hủy' }).getAttribute('href')).toBe(
      `/campaign/${CAMPAIGN_ID}`,
    );
    await next();
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect((await select('Nhóm khách')).value).toBe(uid(50));
    await next();
    expect(textarea().value).toBe('Chào {ten_khach}');
    expect(campaignWrites(calls)).toHaveLength(0);
  });

  it.each([
    ['draft', manager, 'Gửi duyệt', 'submit'],
    ['rejected', manager, 'Gửi duyệt', 'submit'],
    ['draft', owner, 'Xác nhận lên lịch', 'schedule'],
  ] as const)(
    'patches changed content before confirming %s via %s',
    async (status, me, label, action) => {
      const calls = setupEdit(editCampaign(status), undefined, me);
      renderScreen(<Page />);
      await editedConfirm('Chào {ten_khach}!');
      await userEvent.click(confirmButton(label));
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(campaignWrites(calls).map((c) => [c.method, c.path, c.body])).toEqual([
        ['PATCH', `/campaigns/${CAMPAIGN_ID}`, { version: 5, template: 'Chào {ten_khach}!' }],
        ['POST', `/campaigns/${CAMPAIGN_ID}/${action}`, { version: 6 }],
      ]);
    },
  );

  it('submits an unchanged campaign with its existing version and no PATCH', async () => {
    const calls = setupEdit();
    renderScreen(<Page />);
    await editedConfirm();
    await userEvent.click(confirmButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
    expect(campaignWrites(calls).map((c) => [c.method, c.path, c.body])).toEqual([
      ['POST', `/campaigns/${CAMPAIGN_ID}/submit`, { version: 5 }],
    ]);
  });

  it('saves edits as a draft without creating or submitting a campaign', async () => {
    const calls = setupEdit();
    renderScreen(<Page />);
    await editedContent();
    fill('Nội dung mới');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    expect(campaignWrites(calls).map((c) => [c.method, c.body])).toEqual([
      ['PATCH', { version: 5, template: 'Nội dung mới' }],
    ]);
    expect(push).not.toHaveBeenCalled();
  });

  it.each(['paused', 'auto_paused'] as const)(
    'resubmits %s edits through one PATCH and hides draft, submit and schedule actions',
    async (status) => {
      const calls = setupEdit(editCampaign(status), undefined, owner);
      renderScreen(<Page />);
      await screen.findByRole('heading', { level: 1, name: 'Sửa campaign' });
      expect(screen.queryByRole('button', { name: 'Lưu nháp' })).toBeNull();
      await editedConfirm('Chào {ten_khach}!');
      for (const name of ['Lưu nháp', 'Gửi duyệt', 'Xác nhận lên lịch'])
        expect(screen.queryByRole('button', { name })).toBeNull();
      await userEvent.click(confirmButton('Lưu và gửi duyệt lại'));
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(campaignWrites(calls).map((c) => [c.method, c.path, c.body])).toEqual([
        ['PATCH', `/campaigns/${CAMPAIGN_ID}`, { version: 5, template: 'Chào {ten_khach}!' }],
      ]);
    },
  );

  it('returns to an unchanged paused campaign without a mutation', async () => {
    const calls = setupEdit(editCampaign('paused'));
    renderScreen(<Page />);
    await editedConfirm();
    await userEvent.click(confirmButton('Lưu và gửi duyệt lại'));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
    expect(campaignWrites(calls)).toHaveLength(0);
  });

  it('shows a PATCH version conflict without submitting or navigating', async () => {
    const calls = setupEdit(editCampaign(), (c) =>
      c.method === 'PATCH' ? problem(409, 'VERSION_CONFLICT') : undefined,
    );
    renderScreen(<Page />);
    await editedConfirm('Chào {ten_khach}!');
    await userEvent.click(confirmButton());
    expect((await screen.findByText(CONFLICT)).closest('[role="alert"]')).toBeTruthy();
    expect(campaignWrites(calls).map((c) => c.method)).toEqual(['PATCH']);
    expect(push).not.toHaveBeenCalled();
  });

  it('requires a new segment when the saved segment is no longer among the active options', async () => {
    const calls = setupEdit({ ...editCampaign(), segmentId: uid(99) });
    renderScreen(<Page />);
    await screen.findByRole('heading', { level: 1, name: 'Sửa campaign' });
    await next();
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect((await select('Nhóm khách')).value).toBe('');
    await next();
    expect(screen.getByRole('heading', { level: 2, name: 'Đối tượng' })).toBeTruthy();
    expect(screen.getByText('Chọn segment.').closest('[role="alert"]')).toBeTruthy();
    expect(campaignWrites(calls)).toHaveLength(0);
    await userEvent.selectOptions(await select('Nhóm khách'), uid(50));
    await next();
    await heading('Nội dung');
  });

  it('shows a notice with a detail link for a running campaign', async () => {
    setupEdit(editCampaign('running'));
    renderScreen(<Page />);
    expect(await screen.findByText('Campaign ở trạng thái này không sửa được.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Xem chi tiết' }).getAttribute('href')).toBe(
      `/campaign/${CAMPAIGN_ID}`,
    );
    expect(screen.queryByLabelText('Tên campaign')).toBeNull();
  });

  it.each([
    [404, 'NOT_FOUND', /404/],
    [403, 'CAMPAIGN_DISABLED', 'Gói hiện tại chưa có tính năng Campaign. Liên hệ để nâng gói.'],
  ] as const)('handles edit loading error %s %s', async (status, code, text) => {
    setupEdit(editCampaign(), (c) =>
      c.path === `/campaigns/${CAMPAIGN_ID}` ? problem(status, code) : undefined,
    );
    renderScreen(<Page />);
    expect(await screen.findByText(text)).toBeTruthy();
    expect(screen.queryByLabelText('Tên campaign')).toBeNull();
  });

  it('retries a failed edit load', async () => {
    let failed = true;
    setupEdit(editCampaign(), (c) =>
      c.path === `/campaigns/${CAMPAIGN_ID}` && failed ? problem(500, 'INTERNAL') : undefined,
    );
    renderScreen(<Page />);
    expect(await screen.findByText('Không tải được campaign.')).toBeTruthy();
    failed = false;
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByLabelText<HTMLInputElement>('Tên campaign')).toBeTruthy();
  });

  it('shows a skeleton while the edit request is pending', async () => {
    let release: (r: Response) => void = () => undefined;
    const pending = new Promise<Response>((resolve) => (release = resolve));
    setupEdit(editCampaign(), (c) =>
      c.path === `/campaigns/${CAMPAIGN_ID}` ? pending : undefined,
    );
    renderScreen(<Page />);
    expect(await screen.findByRole('status', { name: 'Đang tải campaign' })).toBeTruthy();
    expect(screen.queryByLabelText('Tên campaign')).toBeNull();
    await act(async () => release(json(editCampaign())));
    expect(await screen.findByLabelText('Tên campaign')).toBeTruthy();
  });

  it('rejects editing a campaign outside the create permission branch', async () => {
    setupEdit({ ...editCampaign(), branchId: uid(3) });
    renderScreen(<Page />);
    expect(await screen.findByText(/403/)).toBeTruthy();
    expect(screen.queryByLabelText('Tên campaign')).toBeNull();
  });

  it('keeps the create route when there is no sua parameter and reads no campaign detail', async () => {
    const calls = setupEdit();
    search = '';
    renderScreen(<Page />);
    await userEvent.click(await screen.findByRole('button', { name: 'Tự tạo từ đầu' }));
    expect(
      await screen.findByRole('heading', { level: 1, name: 'Tạo campaign chăm sóc' }),
    ).toBeTruthy();
    expect(screen.getByLabelText<HTMLInputElement>('Tên campaign').value).toBe('');
    expect(saves(calls)).toHaveLength(0);
  });
});

const detailKey = (id = CAMPAIGN_ID) => [...CAMPAIGNS_KEY, 'detail', id];
const editClient = () =>
  new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
function pendingResponse() {
  let release: (response: Response) => void = () => undefined;
  const response = new Promise<Response>((resolve) => (release = resolve));
  return { response, release: (value: Response) => release(value) };
}
function SeedCampaignCache({
  client,
  campaign,
  children,
}: {
  client: QueryClient;
  campaign: Campaign;
  children: ReactNode;
}) {
  // SignedIn establishes the session and clears the cache before this wrapper renders.
  useState(() =>
    client.setQueryData(detailKey(campaign.id), campaign, { updatedAt: Date.now() - 60_000 }),
  );
  return children;
}

describe('campaign wizard: edit query regressions', () => {
  it.each([
    [500, 'INTERNAL'],
    [404, 'NOT_FOUND'],
    [403, 'CAMPAIGN_DISABLED'],
    [200, 'running'],
  ] as const)('keeps typed input after a detail refetch returns %s %s', async (status, code) => {
    const client = editClient();
    let refetching = false;
    setupEdit(editCampaign(), (c) => {
      if (refetching && c.method === 'GET' && c.path === `/campaigns/${CAMPAIGN_ID}`)
        return status === 200 ? json(editCampaign('running')) : problem(status, code);
      return undefined;
    });
    renderScreen(<Page />, client);
    const name = await screen.findByLabelText<HTMLInputElement>('Tên campaign');
    fireEvent.change(name, { target: { value: 'Tên đang sửa' } });
    refetching = true;
    await act(async () => {
      await client.invalidateQueries({ queryKey: CAMPAIGNS_KEY });
      // Query observer notifications are scheduled after the request settles.
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(client.getQueryState(detailKey())?.status).toBe(status === 200 ? 'success' : 'error');
    expect(screen.getByLabelText('Tên campaign')).toBe(name);
    expect(name.value).toBe('Tên đang sửa');
    expect(screen.queryByText('Không tải được campaign.')).toBeNull();
    expect(screen.queryByText('Campaign ở trạng thái này không sửa được.')).toBeNull();
  });

  it('keeps the paused wizard through its PATCH refetch until navigation', async () => {
    const client = editClient();
    const refreshed = pendingResponse();
    let patched = false;
    const calls = setupEdit(editCampaign('paused'), (c) => {
      if (c.method === 'PATCH') {
        patched = true;
        return json({ ...editCampaign('pending_approval'), template: 'Nội dung mới', version: 6 });
      }
      if (patched && c.method === 'GET' && c.path === `/campaigns/${CAMPAIGN_ID}`)
        return refreshed.response;
      return undefined;
    });
    const view = renderScreen(<Page />, client);
    await editedConfirm('Nội dung mới');
    let sawNotEditable = false;
    const observer = new MutationObserver((changes) => {
      for (const change of changes)
        for (const node of change.addedNodes)
          if (node.textContent?.includes('Campaign ở trạng thái này không sửa được.'))
            sawNotEditable = true;
    });
    observer.observe(view.container, { childList: true, subtree: true });
    try {
      await userEvent.click(confirmButton('Lưu và gửi duyệt lại'));
      await vi.waitFor(() =>
        expect(
          calls.filter((c) => c.method === 'GET' && c.path === `/campaigns/${CAMPAIGN_ID}`),
        ).toHaveLength(2),
      );
      expect(push).not.toHaveBeenCalled();
      await act(async () => {
        refreshed.release(json(editCampaign('pending_approval')));
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(client.getQueryData<Campaign>(detailKey())?.status).toBe('pending_approval');
      expect(screen.getByRole('heading', { level: 2, name: 'Xác nhận' })).toBeTruthy();
      expect(screen.queryByText('Campaign ở trạng thái này không sửa được.')).toBeNull();
      expect(sawNotEditable).toBe(false);
      expect(campaignWrites(calls).map((c) => c.method)).toEqual(['PATCH']);
    } finally {
      observer.disconnect();
    }
  });

  it.each([false, true])(
    'waits for a stale campaign reload before taking its snapshot (reload fails: %s)',
    async (fails) => {
      const client = editClient();
      const reload = pendingResponse();
      const cached = { ...editCampaign(), name: 'Tên trong cache', version: 4 };
      const fresh = { ...editCampaign(), name: 'Tên mới từ server' };
      setupEdit(fresh, (c) =>
        c.method === 'GET' && c.path === `/campaigns/${CAMPAIGN_ID}` ? reload.response : undefined,
      );
      renderScreen(
        <SeedCampaignCache client={client} campaign={cached}>
          <Page />
        </SeedCampaignCache>,
        client,
      );
      expect(await screen.findByRole('status', { name: 'Đang tải campaign' })).toBeTruthy();
      expect(screen.queryByLabelText('Tên campaign')).toBeNull();
      await act(async () => reload.release(fails ? problem(500, 'INTERNAL') : json(fresh)));
      expect((await screen.findByLabelText<HTMLInputElement>('Tên campaign')).value).toBe(
        fails ? cached.name : fresh.name,
      );
      expect(screen.queryByText('Không tải được campaign.')).toBeNull();
    },
  );

  it('takes a new snapshot when the sua id changes', async () => {
    const other = { ...editCampaign(), id: uid(71), name: 'Campaign khác' };
    setupEdit(editCampaign(), (c) =>
      c.path === `/campaigns/${other.id}` ? json(other) : undefined,
    );
    function SwitchCampaign() {
      const [id, setId] = useState(CAMPAIGN_ID);
      search = `sua=${id}`;
      return (
        <>
          <button onClick={() => setId(other.id)}>Open another campaign</button>
          <Page />
        </>
      );
    }
    renderScreen(<SwitchCampaign />);
    fireEvent.change(await screen.findByLabelText('Tên campaign'), {
      target: { value: 'Tên đang sửa' },
    });
    await userEvent.click(screen.getByRole('button', { name: 'Open another campaign' }));
    await vi.waitFor(() =>
      expect(screen.getByLabelText<HTMLInputElement>('Tên campaign').value).toBe(other.name),
    );
    expect(screen.getByRole('link', { name: '← Campaign' }).getAttribute('href')).toBe(
      `/campaign/${other.id}`,
    );
  });
});

describe('campaign wizard: saved segment lookup regressions', () => {
  it('loads the saved segment from page 2 once, selects it and submits successfully', async () => {
    const client = editClient();
    const secondPage = pendingResponse();
    const calls = setupEdit(editCampaign(), (c) => {
      if (c.method !== 'GET' || c.path !== '/segments') return undefined;
      return new URLSearchParams(c.search).has('cursor')
        ? secondPage.response
        : json({
            items: Array.from({ length: 30 }, (_, i) => segment(10 + i, `Segment ${i}`, uid(2))),
            nextCursor: 'page-2',
          });
    });
    renderScreen(<Page />, client);
    await screen.findByRole('heading', { level: 1, name: 'Sửa campaign' });
    await vi.waitFor(() =>
      expect(
        calls.filter((c) => c.path === '/segments' && c.search.includes('cursor=page-2')),
      ).toHaveLength(1),
    );
    expect(saveButton().getAttribute('aria-disabled')).not.toBe('true');
    await next();
    await heading('Đối tượng');
    await act(async () =>
      secondPage.release(json({ items: [segment(50, 'Khách Q1', uid(2))], nextCursor: null })),
    );
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect((await select('Nhóm khách')).value).toBe(uid(50));
    expect(
      calls
        .filter((c) => c.path === '/segments')
        .map((c) => new URLSearchParams(c.search).get('cursor')),
    ).toEqual([null, 'page-2']);
    for (const label of ['Nội dung', 'Lịch gửi', 'Xác nhận']) {
      await next();
      await heading(label);
    }
    expect(screen.getByText('Khách Q1')).toBeTruthy();
    await userEvent.click(confirmButton());
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
    expect(campaignWrites(calls).map((c) => [c.method, c.path, c.body])).toEqual([
      ['POST', `/campaigns/${CAMPAIGN_ID}/submit`, { version: 5 }],
    ]);
  });

  it('allows saving edits while the segment list is still loading', async () => {
    const list = pendingResponse();
    const calls = setupEdit(editCampaign(), (c) =>
      c.path === '/segments' ? list.response : undefined,
    );
    renderScreen(<Page />);
    fireEvent.change(await screen.findByLabelText('Tên campaign'), {
      target: { value: 'Tên mới' },
    });
    expect(saveButton().getAttribute('aria-disabled')).not.toBe('true');
    await userEvent.click(saveButton());
    await screen.findByText('Đã lưu nháp.');
    expect(campaignWrites(calls).map((c) => [c.method, c.body])).toEqual([
      ['PATCH', { version: 5, name: 'Tên mới' }],
    ]);
    await act(async () => list.release(json(segments)));
  });

  it.each(['first page', 'next page'])(
    'keeps the saved segment after the %s fails and allows save and confirm',
    async (failedPage) => {
      const client = editClient();
      const calls = setupEdit(editCampaign(), (c) => {
        if (c.path !== '/segments') return undefined;
        if (failedPage === 'next page' && !new URLSearchParams(c.search).has('cursor'))
          return json({ items: [segment(52, 'Khách khác', null)], nextCursor: 'page-2' });
        return problem(500, 'INTERNAL');
      });
      renderScreen(<Page />, client);
      await screen.findByLabelText('Tên campaign');
      await vi.waitFor(() =>
        expect(client.getQueryState(['segments', 'list', 'active'])?.status).toBe('error'),
      );
      fireEvent.change(screen.getByLabelText('Tên campaign'), { target: { value: 'Tên mới' } });
      expect(saveButton().getAttribute('aria-disabled')).not.toBe('true');
      await userEvent.click(saveButton());
      await screen.findByText('Đã lưu nháp.');
      for (const label of ['Đối tượng', 'Nội dung', 'Lịch gửi', 'Xác nhận']) {
        await next();
        await heading(label);
        expect(screen.queryByText('Chọn segment.')).toBeNull();
        if (failedPage === 'next page')
          expect(calls.filter((c) => c.path === '/segments')).toHaveLength(2);
        else expect(calls.filter((c) => c.path === '/segments')).toHaveLength(1);
      }
      await userEvent.click(confirmButton());
      await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${CAMPAIGN_ID}`));
      expect(campaignWrites(calls).map((c) => [c.method, c.body])).toEqual([
        ['PATCH', { version: 5, name: 'Tên mới' }],
        ['POST', { version: 6 }],
      ]);
      if (failedPage === 'next page')
        expect(calls.filter((c) => c.path === '/segments')).toHaveLength(2);
    },
  );

  it('retries the saved segment lookup when refresh is explicitly requested', async () => {
    const client = editClient();
    let recovered = false;
    const calls = setupEdit(editCampaign(), (c) => {
      if (c.path !== '/segments') return undefined;
      if (!new URLSearchParams(c.search).has('cursor'))
        return json({ items: [segment(52, 'Khách khác', null)], nextCursor: 'page-2' });
      return recovered
        ? json({ items: [segment(50, 'Khách Q1', uid(2))], nextCursor: null })
        : problem(500, 'INTERNAL');
    });
    renderScreen(<Page />, client);
    await screen.findByLabelText('Tên campaign');
    await vi.waitFor(() =>
      expect(client.getQueryState(['segments', 'list', 'active'])?.status).toBe('error'),
    );
    await next();
    await heading('Đối tượng');
    expect(calls.filter((c) => c.path === '/segments')).toHaveLength(2);
    recovered = true;
    await userEvent.click(screen.getByRole('button', { name: 'Làm mới' }));
    await screen.findByRole('option', { name: 'Khách Q1' });
    expect((await select('Nhóm khách')).value).toBe(uid(50));
    expect(
      calls
        .filter((c) => c.path === '/segments')
        .map((c) => new URLSearchParams(c.search).get('cursor')),
    ).toEqual([null, 'page-2', null, 'page-2']);
  });
});
