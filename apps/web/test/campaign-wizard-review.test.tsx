// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode, useState, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import { WizardStepConfirm } from '../components/campaign/wizard-step-confirm';
import { WizardStepEligibility } from '../components/campaign/wizard-step-eligibility';
import type { Me } from '../lib/auth/use-me';
import { emptyContinuous, type ContinuousDraft } from '../lib/campaign/continuous';
import { emptyWizardDraft } from '../lib/campaign/wizard';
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

vi.mock('../lib/campaign/rollout', () => ({ CONTINUOUS_UI_COMPLETE: true }));
vi.mock('@spamkt/shared', async (orig) => ({
  ...(await orig<typeof import('@spamkt/shared')>()),
  isCampaignKindAvailable: () => true,
  isCampaignTriggerAvailable: () => true,
}));
const push = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: {
    ...ownerMe.permissions,
    'campaign.create': ALL,
    'campaign.approve': ALL,
    'channel.view': ALL,
  },
} as unknown as Me;
const manager = {
  ...managerMe,
  permissions: { ...managerMe.permissions, 'campaign.create': ALL, 'channel.view': ALL },
} as unknown as Me;
const ACCOUNT = uid(10);
const PREVIEW = '/campaigns/eligibility-preview';
const eligibility = {
  total: 125,
  afterExclusions: 100,
  exclusions: [
    { reason: 'frequency_cap', count: 5 },
    { reason: 'opted_out', count: 20 },
    { reason: 'no_thread', count: 0 },
  ],
  sample: null,
};
const segment = {
  id: uid(50),
  name: 'Khách Q1',
  branchId: uid(2),
  filter: {},
  filterVersion: 1,
  status: 'active',
  version: 1,
};
function setup(extra: (c: Call) => Response | Promise<Response> | undefined = () => undefined) {
  return mockApi((c) => {
    const response = extra(c);
    if (response !== undefined) return response;
    if (c.path === '/channel-accounts/health')
      return json({
        items: [
          {
            id: ACCOUNT,
            branchId: uid(2),
            branchName: 'Cơ sở Q1',
            displayName: 'Zalo Q1',
            sessionState: 'connected',
          },
        ],
        nextCursor: null,
      });
    if (c.path === `/branches/${uid(2)}/services`) return json({ items: [] });
    if (c.path === '/segments') return json({ items: [segment], nextCursor: null });
    if (c.path === '/tenant/campaign')
      return json({
        approvalRequired: true,
        autoPauseErrorPct: 5,
        maxPerCustomer7d: 2,
        sendWindowStart: '08:00',
        sendWindowEnd: '20:00',
        unfriendedLimit: { perDay: 20 },
      });
    if (c.path === PREVIEW) return json(eligibility);
    if (c.path === '/campaigns' && c.method === 'POST')
      return json({
        ...c.body,
        id: uid(70),
        version: 1,
        startsAt: null,
        template: null,
        segmentId: c.body.segmentId ?? null,
      });
    if (/\/campaigns\/[^/]+\/(schedule|submit)$/.test(c.path)) return json({});
    return undefined;
  });
}
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
});
afterEach(() => {
  cleanup();
  push.mockClear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const heading = (name: string) => screen.findByRole('heading', { level: 2, name });
async function next() {
  vi.advanceTimersByTime(500);
  await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
  vi.advanceTimersByTime(500);
}
async function audience(kind = 'Tái kích hoạt', trigger?: string) {
  await userEvent.click(screen.getByRole('radio', { name: kind }));
  if (trigger)
    await userEvent.selectOptions(screen.getByRole('combobox', { name: 'Kích hoạt' }), trigger);
  await userEvent.type(screen.getByLabelText('Tên campaign'), 'Chăm sóc liên tục');
  await userEvent.selectOptions(await screen.findByLabelText('Tài khoản Zalo gửi'), ACCOUNT);
  await next();
  await heading('Đối tượng');
}
async function confirmFromAudience() {
  await next();
  await heading('Nội dung');
  screen.getAllByLabelText('Nội dung tin nhắn').forEach((input, i) =>
    fireEvent.change(input, {
      target: { value: `Chào {ten_khach} ở {co_so} ${i + 1}: {link_dat_lich}` },
    }),
  );
  const delays = screen.queryAllByLabelText('Khoảng cách (ngày)');
  if (delays[1]) fireEvent.change(delays[1], { target: { value: '2' } });
  await next();
  await heading('Lịch gửi');
  fireEvent.change(screen.getByLabelText('Ngày kết thúc'), { target: { value: '2027-02-25' } });
  await next();
  await heading('Hàng rào an toàn');
  await next();
  await heading('Xác nhận');
}
const summaryValue = (name: string) =>
  screen.getByText(name, { selector: 'dt' }).nextElementSibling?.textContent;
const previewCalls = (calls: Call[]) => calls.filter((c) => c.path === PREVIEW);

describe('continuous campaign audience', () => {
  it('requests exact reactivation eligibility, ordered nonzero exclusions and no sample line for null', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={owner} />);
    await audience();
    const summary = await screen.findByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100');
    expect(summary.closest('[aria-live]')?.getAttribute('aria-live')).toBe('polite');
    expect(previewCalls(calls).map((c) => [c.method, c.body])).toEqual([
      [
        'POST',
        {
          kind: 'reactivation',
          branchId: uid(2),
          channelAccountId: ACCOUNT,
          trigger: { type: 'reactivation', inactiveDays: 60 },
        },
      ],
    ]);
    expect(
      screen
        .getAllByRole('listitem')
        .slice(6)
        .map((li) => li.textContent),
    ).toEqual(['Không nhận campaign 20', 'Đủ số tin trong 7 ngày 5']);
    expect(screen.queryByText(/Ví dụ khách:/)).toBeNull();
    await userEvent.selectOptions(screen.getByLabelText('Segment'), uid(50));
    await screen.findByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100');
    await vi.waitFor(() => expect(previewCalls(calls).at(-1)?.body.segmentId).toBe(uid(50)));
  });
  it('renders sample names and the unnamed fallback without rendering a phone', async () => {
    setup((c) =>
      c.path === PREVIEW
        ? json({
            ...eligibility,
            sample: [
              { id: uid(80), name: 'Mai', phone: '0912345678' },
              { id: uid(81), name: null, phone: '09xx xxx 111' },
            ],
          })
        : undefined,
    );
    renderScreen(<CampaignWizard me={owner} />);
    await audience();
    expect(await screen.findByText('Ví dụ khách: Mai · Khách chưa có tên')).toBeTruthy();
    expect(document.body.textContent).not.toMatch(/0912345678|09xx xxx 111/);
    expect(screen.getByText(/Ví dụ khách:/).textContent).not.toMatch(/null/);
  });
  it('re-requests changed inactive days and never uses a stale count in confirmation', async () => {
    let release!: (r: Response) => void;
    const calls = setup((c) =>
      c.path === PREVIEW && (c.body.trigger as { inactiveDays: number }).inactiveDays === 90
        ? new Promise((resolve) => {
            release = resolve;
          })
        : undefined,
    );
    renderScreen(<CampaignWizard me={owner} />);
    await audience();
    await screen.findByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100');
    await userEvent.click(screen.getByRole('button', { name: '1. Loại & nơi gửi' }));
    fireEvent.change(screen.getByLabelText('Số ngày chưa quay lại'), { target: { value: '90' } });
    await next();
    await heading('Đối tượng');
    expect(screen.queryByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100')).toBeNull();
    await confirmFromAudience();
    expect(summaryValue('Số khách xem trước')).toBe('—');
    expect(previewCalls(calls)).toHaveLength(2);
    await act(async () => release(json({ ...eligibility, afterExclusions: 75, total: 100 })));
    expect(summaryValue('Số khách xem trước')).toBe('—');
  });
  it('uses an event note without requesting eligibility and allows no narrowing', async () => {
    const calls = setup((c) =>
      c.path === '/segments' ? json({ items: [], nextCursor: null }) : undefined,
    );
    renderScreen(<CampaignWizard me={owner} />);
    await audience('Theo sự kiện');
    expect(screen.getByText('Người nhận được xác định khi sự kiện xảy ra.')).toBeTruthy();
    expect(
      (await screen.findByRole<HTMLOptionElement>('option', { name: 'Không thu hẹp' })).disabled,
    ).toBe(false);
    expect(screen.queryByText('Chưa có segment dùng được cho cơ sở này.')).toBeNull();
    await next();
    await heading('Nội dung');
    expect(previewCalls(calls)).toEqual([]);
  });
  it('requires a segment for segment-entry and posts the drip body once selected', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={owner} />);
    await audience('Drip', 'segment_entry');
    expect(
      screen.getByText('Nhập đủ thông tin kích hoạt (và chọn segment nếu cần) để xem số khách.'),
    ).toBeTruthy();
    await next();
    expect(screen.getByRole('alert').textContent).toBe('Chọn segment.');
    expect(previewCalls(calls)).toEqual([]);
    await userEvent.selectOptions(await screen.findByLabelText('Segment'), uid(50));
    await screen.findByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100');
    expect(previewCalls(calls)[0]?.body).toEqual({
      kind: 'drip',
      branchId: uid(2),
      channelAccountId: ACCOUNT,
      trigger: { type: 'segment_entry' },
      segmentId: uid(50),
    });
    await next();
    await heading('Nội dung');
  });
  it('deduplicates StrictMode effects and retries a failed preview explicitly', async () => {
    let attempts = 0;
    const calls = setup((c) =>
      c.path === PREVIEW && ++attempts === 1 ? problem(403, 'FORBIDDEN') : undefined,
    );
    const draft = {
      ...emptyWizardDraft(uid(2)),
      channelAccountId: ACCOUNT,
      continuous: emptyContinuous('reactivation'),
    };
    renderScreen(
      <StrictMode>
        <WizardStepEligibility draft={draft} onResult={vi.fn()} />
      </StrictMode>,
    );
    expect(await screen.findByText('Bạn không có quyền thực hiện thao tác này.')).toBeTruthy();
    expect(previewCalls(calls)).toHaveLength(1);
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100');
    expect(previewCalls(calls)).toHaveLength(2);
  });
});

describe('continuous confirmation and server errors', () => {
  it.each([
    [{}, 'Hoàn thành dịch vụ · Mọi dịch vụ · sau 1 ngày'],
    [
      { serviceMode: 'some', serviceIds: [uid(40), uid(41)], delayValue: '2', delayUnit: 'hour' },
      'Hoàn thành dịch vụ · 2 dịch vụ · sau 2 giờ',
    ],
    [{ triggerType: 'new_customer', delayUnit: 'hour' }, 'Khách mới · sau 1 giờ'],
    [
      { kind: 'reactivation', triggerType: 'reactivation' },
      'Khách lâu chưa quay lại · sau 60 ngày không quay lại',
    ],
  ] satisfies [Partial<ContinuousDraft>, string][])(
    'summarizes trigger settings %j',
    (patch, text) => {
      setup();
      const draft = {
        ...emptyWizardDraft(uid(2)),
        continuous: { ...emptyContinuous('event'), ...patch },
      };
      renderScreen(
        <WizardStepConfirm
          me={owner}
          draft={draft}
          preview={null}
          startsAt={null}
          message={null}
          audienceCount={0}
        />,
      );
      expect(summaryValue('Kích hoạt')).toBe(text);
      expect(summaryValue('Số khách xem trước')).toBe('0 khách');
      expect(screen.getByText('Nhập nội dung hợp lệ để xem trước.')).toBeTruthy();
    },
  );
  it.each([
    [owner, 'Xác nhận lên lịch', 'schedule'],
    [manager, 'Gửi duyệt', 'submit'],
  ] as const)('creates then %s confirms with fake-customer bubbles', async (me, label, action) => {
    const calls = setup();
    renderScreen(<CampaignWizard me={me} />);
    await audience('Drip', 'segment_entry');
    await userEvent.selectOptions(await screen.findByLabelText('Segment'), uid(50));
    await screen.findByText('Đủ điều kiện 125 · Còn lại sau loại trừ an toàn 100');
    await confirmFromAudience();
    for (const [key, value] of [
      ['Tên', 'Chăm sóc liên tục'],
      ['Loại', 'Drip'],
      ['Cơ sở', 'Cơ sở Q1'],
      ['Zalo gửi', 'Zalo Q1'],
      ['Kích hoạt', 'Vào segment'],
      ['Segment', 'Khách Q1'],
      ['Số khách xem trước', '100 khách'],
      ['Bắt đầu', 'Khi được duyệt hoặc lên lịch'],
      ['Kết thúc', '25/02/2027 · còn 86 ngày'],
    ])
      expect(summaryValue(key!)).toBe(value);
    for (const [i, day] of [0, 2].entries()) {
      const region = screen.getByRole('region', { name: `Ngày ${day} · Bước ${i + 1}` });
      expect(
        within(region).getByText(`Chào Ngọc Anh ở Cơ sở Q1 ${i + 1}: [link đặt lịch]`),
      ).toBeTruthy();
      expect(region.textContent).not.toContain('{link_dat_lich}');
    }
    expect(screen.getByText('Khách mẫu là dữ liệu giả.')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: label }));
    await vi.waitFor(() => expect(push).toHaveBeenCalledWith(`/campaign/${uid(70)}`));
    const writes = calls.filter((c) => c.method === 'POST' && c.path !== PREVIEW);
    expect(writes.map((c) => c.path)).toEqual(['/campaigns', `/campaigns/${uid(70)}/${action}`]);
    expect(writes[0]?.body).toMatchObject({
      kind: 'drip',
      steps: [
        { delayDays: 0, template: expect.any(String) },
        { delayDays: 2, template: expect.any(String) },
      ],
    });
    expect(writes[1]?.body).toEqual({ version: 1 });
  });
  it.each([
    [
      'END_DATE_INVALID',
      'Lịch gửi',
      'Ngày kết thúc sau ngày bắt đầu, tối đa 90 ngày.',
      'Ngày kết thúc',
      '2027-02-26',
    ],
    [
      'TRIGGER_INVALID',
      'Loại & nơi gửi',
      'Cấu hình kích hoạt không hợp lệ.',
      'Số ngày chưa quay lại',
      '90',
    ],
    [
      'STEPS_INVALID',
      'Nội dung',
      'Chuỗi cần 2–5 bước, cách 0–60 ngày.',
      'Nội dung tin nhắn',
      'Tin mới',
    ],
    [
      'TEMPLATE_INVALID',
      'Nội dung',
      'Nội dung có biến không hợp lệ hoặc quá dài.',
      'Nội dung tin nhắn',
      'Tin mới',
    ],
    ['END_DATE_REQUIRED', 'Lịch gửi', 'Cần chọn ngày kết thúc.', 'Ngày kết thúc', '2027-02-26'],
  ])(
    'routes %s under the step fields, preserves the draft and clears on editing',
    async (code, step, text, field, value) => {
      setup((c) => (c.path.endsWith('/schedule') ? problem(422, code!) : undefined));
      renderScreen(<CampaignWizard me={owner} />);
      await audience();
      await confirmFromAudience();
      await userEvent.click(screen.getByRole('button', { name: 'Xác nhận lên lịch' }));
      await heading(step!);
      const error = await screen.findByText(text!);
      expect(error.getAttribute('role')).toBe('alert');
      expect(screen.getAllByText(text!)).toHaveLength(1);
      const input = screen.getByLabelText<HTMLInputElement>(field!);
      expect(input.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      if (field === 'Ngày kết thúc') expect(input.value).toBe('2027-02-25');
      expect(screen.getByText(/Bản nháp đã được lưu/)).toBeTruthy();
      fireEvent.change(input, { target: { value } });
      expect(screen.queryByText(text!)).toBeNull();
      expect(push).not.toHaveBeenCalled();
    },
  );
  it.each([
    ['CAMPAIGN_CHANNEL_UNAVAILABLE', 'Tài khoản Zalo chưa kết nối hoặc không thuộc cơ sở này.'],
    [
      'CAMPAIGN_LIMIT_REACHED',
      'Đã đạt giới hạn: tối đa 5 campaign đang lên lịch hoặc đang gửi mỗi cơ sở, 5.000 người nhận mỗi campaign.',
    ],
    ['CAMPAIGN_KIND_UNAVAILABLE', 'Loại campaign này chưa được hỗ trợ.'],
  ])('keeps the existing sentence for %s', async (code, text) => {
    setup((c) => (c.path.endsWith('/schedule') ? problem(422, code!) : undefined));
    renderScreen(<CampaignWizard me={owner} />);
    await audience();
    await confirmFromAudience();
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận lên lịch' }));
    expect(await screen.findByText(text!)).toBeTruthy();
    const link = screen.queryByRole('link', { name: 'Kết nối Zalo' });
    expect(link?.getAttribute('href') ?? null).toBe(
      code === 'CAMPAIGN_CHANNEL_UNAVAILABLE' ? '/cai-dat/kenh-zalo' : null,
    );
  });
  it('hides the channel settings link after channel.view is removed', async () => {
    setup((c) =>
      c.path.endsWith('/schedule') ? problem(422, 'CAMPAIGN_CHANNEL_UNAVAILABLE') : undefined,
    );
    renderScreen(<RevocableChannelWizard />);
    await audience();
    await confirmFromAudience();
    await userEvent.click(screen.getByRole('button', { name: 'Revoke channel view' }));
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận lên lịch' }));
    await screen.findByText('Tài khoản Zalo chưa kết nối hoặc không thuộc cơ sở này.');
    expect(screen.queryByRole('link', { name: 'Kết nối Zalo' })).toBeNull();
  });
  it('reaches and submits every step using Tab and Enter', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await userEvent.click(screen.getByRole('radio', { name: 'Theo sự kiện' }));
    fireEvent.change(screen.getByLabelText('Tên campaign'), { target: { value: 'Bàn phím' } });
    await userEvent.selectOptions(await screen.findByLabelText('Tài khoản Zalo gửi'), ACCOUNT);
    for (const name of ['Đối tượng', 'Nội dung', 'Lịch gửi', 'Hàng rào an toàn', 'Xác nhận']) {
      if (screen.queryByLabelText('Nội dung tin nhắn'))
        fireEvent.change(screen.getByLabelText('Nội dung tin nhắn'), {
          target: { value: 'Chào {ten_khach}' },
        });
      if (screen.queryByLabelText('Ngày kết thúc'))
        fireEvent.change(screen.getByLabelText('Ngày kết thúc'), {
          target: { value: '2027-02-25' },
        });
      await tabToSubmit('Tiếp tục');
      await heading(name);
    }
    await tabToSubmit('Xác nhận lên lịch');
    await vi.waitFor(() => expect(push).toHaveBeenCalled());
  });
});
function RevocableChannelWizard() {
  const [me, setMe] = useState(owner);
  return (
    <>
      <button
        onClick={() => {
          const permissions = { ...me.permissions };
          delete permissions['channel.view'];
          setMe({ ...me, permissions });
        }}
      >
        Revoke channel view
      </button>
      <CampaignWizard me={me} />
    </>
  );
}
async function tabToSubmit(name: string) {
  vi.advanceTimersByTime(500);
  const button = screen.getByRole('button', { name });
  for (let i = 0; document.activeElement !== button && i < 50; i++) await userEvent.tab();
  expect(document.activeElement).toBe(button);
  await userEvent.keyboard('{Enter}');
  vi.advanceTimersByTime(500);
}
