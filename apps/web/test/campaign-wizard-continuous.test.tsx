// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import { WizardStepEndDate } from '../components/campaign/wizard-step-end-date';
import { WizardStepSequence } from '../components/campaign/wizard-step-sequence';
import type { Me } from '../lib/auth/use-me';
import { emptyContinuous } from '../lib/campaign/continuous';
import type { WizardError } from '../lib/campaign/wizard';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const flags = vi.hoisted(() => ({ ui: true, triggers: new Set<string>() }));
vi.mock('../lib/campaign/rollout', () => ({
  get CONTINUOUS_UI_COMPLETE() {
    return flags.ui;
  },
}));
vi.mock('@spamkt/shared', async (orig) => ({
  ...(await orig<typeof import('@spamkt/shared')>()),
  isCampaignKindAvailable: (k: string) => flags.triggers.size > 0 && k !== 'reactivation',
  isCampaignTriggerAvailable: (t: string) => flags.triggers.has(t),
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
beforeEach(() => {
  flags.ui = true;
  flags.triggers.clear();
  flags.triggers.add('appointment_completed');
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-01T01:00:00Z'));
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'channel.view': ALL },
} as unknown as Me;
const ACCOUNT = uid(10);
const NAME = 'Chăm sóc sau dịch vụ';
const END = '2027-02-25';
const MESSAGE = 'Chào {ten_khach}';
const guardrails = [
  'Mỗi khách tối đa một lượt mỗi campaign (sinh nhật: mỗi năm)',
  'Dừng chuỗi khi khách trả lời, đặt lịch qua link, từ chối nhận, rời segment hoặc hồ sơ được gộp',
  'Tin quá 24 giờ so với mốc dự kiến bị bỏ, không gửi dồn',
  'Tự kết thúc vào ngày kết thúc; gia hạn cần duyệt lại',
];

function setup(save?: (call: Call) => Response) {
  return mockApi((c) => {
    if (c.path === '/channel-accounts/health')
      return json({
        items: [
          {
            id: ACCOUNT,
            branchId: uid(2),
            branchName: 'Cơ sở Q1',
            displayName: 'Zalo Q1',
            sessionState: 'connected',
            drops24h: 0,
            lastConnectedAt: null,
            lastEventAt: null,
            lastProbeAt: null,
            statusChangedAt: '2026-11-20T03:00:00Z',
            statusReason: null,
            unconfirmed: false,
          },
        ],
        nextCursor: null,
        asOf: '2026-11-20T03:00:00Z',
      });
    if (c.path === `/branches/${uid(2)}/services`) return json({ items: [] });
    if (c.path === '/segments') return json({ items: [], nextCursor: null });
    if (c.path === '/tenant/campaign')
      return json({
        approvalRequired: true,
        autoPauseErrorPct: 5,
        maxPerCustomer7d: 2,
        sendWindowStart: '08:00',
        sendWindowEnd: '20:00',
        unfriendedLimit: { perDay: 20 },
      });
    if (c.path === '/campaigns' && c.method === 'POST')
      return (
        save?.(c) ??
        json({
          ...c.body,
          id: uid(70),
          version: 1,
          segmentId: c.body.segmentId ?? null,
          template: null,
          startsAt: null,
        })
      );
    if (c.path === `/campaigns/${uid(70)}` && c.method === 'PATCH')
      return json({
        ...expectedBody('event'),
        ...c.body,
        id: uid(70),
        version: 2,
        segmentId: null,
        template: null,
        startsAt: null,
      });
    return undefined;
  });
}
function expectedBody(kind: 'event' | 'drip') {
  return {
    name: NAME,
    branchId: uid(2),
    channelAccountId: ACCOUNT,
    kind,
    trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 },
    steps:
      kind === 'drip'
        ? [
            { delayDays: 0, template: MESSAGE },
            { delayDays: 2, template: 'Tin sau' },
          ]
        : [{ delayDays: 0, template: MESSAGE }],
    endsAt: '2027-02-25T16:59:00.000Z',
  };
}
const heading = (name: string) => screen.findByRole('heading', { level: 2, name });
const texts = () =>
  screen.getAllByRole<HTMLTextAreaElement>('textbox', { name: 'Nội dung tin nhắn' });
const fill = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
async function next() {
  vi.advanceTimersByTime(500);
  await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
  vi.advanceTimersByTime(500);
}
async function toContent(kind: 'event' | 'drip') {
  await userEvent.click(
    screen.getByRole('radio', { name: kind === 'drip' ? 'Drip' : 'Theo sự kiện' }),
  );
  await userEvent.selectOptions(await screen.findByLabelText('Tài khoản Zalo gửi'), ACCOUNT);
  await userEvent.type(screen.getByLabelText('Tên campaign'), `${NAME}{Enter}`);
  expect(document.activeElement).toBe(await heading('Đối tượng'));
  await next();
  await heading('Nội dung');
}
async function toEnd(kind: 'event' | 'drip') {
  await toContent(kind);
  fill(texts()[0]!, MESSAGE);
  if (kind === 'drip') {
    fill(texts()[1]!, 'Tin sau');
    fill(screen.getAllByRole('spinbutton', { name: 'Khoảng cách (ngày)' })[1]!, '2');
  }
  await next();
  await heading('Lịch gửi');
}

describe('continuous campaign content, end date and saving', () => {
  it('advances on Enter, adds up to five steps, restores focus on removal and diagrams days', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent('drip');
    fill(texts()[0]!, MESSAGE);
    fill(screen.getAllByRole('spinbutton', { name: 'Khoảng cách (ngày)' })[1]!, '2');
    const diagram = screen.getByRole('list', { name: 'Sơ đồ các bước' });
    expect(
      within(diagram)
        .getAllByRole('listitem')
        .map((li) => li.textContent),
    ).toEqual(['Ngày 0 · Bước 1', '→Ngày 2 · Bước 2']);
    const add = screen.getByRole('button', { name: '+ Thêm bước' });
    for (let n = 3; n <= 5; n += 1) {
      await userEvent.click(add);
      expect(texts()).toHaveLength(n);
      expect(document.activeElement).toBe(texts()[n - 1]);
    }
    expect(add.getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByText('Tối đa 5 bước.')).toBeTruthy();
    await userEvent.click(add);
    expect(texts()).toHaveLength(5);
    await userEvent.click(screen.getByRole('button', { name: 'Xóa bước 4' }));
    expect(texts()).toHaveLength(4);
    expect(document.activeElement).toBe(texts()[2]);
    fill(screen.getAllByRole('spinbutton', { name: 'Khoảng cách (ngày)' })[1]!, '61');
    expect(screen.queryByRole('list', { name: 'Sơ đồ các bước' })).toBeNull();
    const delayError = screen.getAllByText('Chuỗi cần 2–5 bước, cách 0–60 ngày.')[0]!;
    expect(screen.getAllByRole('spinbutton')[1]?.getAttribute('aria-describedby')).toContain(
      delayError.id,
    );
  });

  it('inserts variables at the selected message caret and associates a template error with its field', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toContent('drip');
    const second = texts()[1]!;
    fill(texts()[0]!, 'Tin đầu');
    fill(second, 'Chào chị');
    second.setSelectionRange(5, 8);
    await userEvent.click(screen.getAllByRole('button', { name: 'Chèn tên khách' })[1]!);
    expect(second.value).toBe(MESSAGE);
    expect(second.selectionStart).toBe(MESSAGE.length);
    expect(document.activeElement).toBe(second);
    fill(second, '{xyz}');
    const error = screen.getByText('Chỉ dùng các biến {ten_khach}, {co_so}, {link_dat_lich}.');
    expect(second.getAttribute('aria-invalid')).toBe('true');
    expect(second.getAttribute('aria-describedby')).toContain(error.id);
    expect(texts()[0]?.getAttribute('aria-invalid')).toBeNull();
  });

  it('requires an end date under the field and shows the valid date bounds and days remaining', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await toEnd('event');
    expect(screen.getByRole('button', { name: 'Lưu nháp' }).getAttribute('aria-disabled')).toBe(
      'true',
    );
    await next();
    const field = screen.getByLabelText<HTMLInputElement>('Ngày kết thúc');
    const error = screen.getByText('Cần chọn ngày kết thúc.');
    expect(field.getAttribute('aria-invalid')).toBe('true');
    expect(field.getAttribute('aria-describedby')).toContain(error.id);
    expect(field.parentElement?.contains(error)).toBe(true);
    expect(field.compareDocumentPosition(error) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(field.min).toBe('2026-12-02');
    expect(field.max).toBe('2027-02-28');
    fill(field, END);
    expect(screen.queryByText('Cần chọn ngày kết thúc.')).toBeNull();
    expect(screen.getByText('còn 86 ngày')).toBeTruthy();
    expect(
      screen.getByText(
        'Bắt đầu khi được duyệt hoặc lên lịch. Kết thúc vào cuối ngày này; gia hạn cần duyệt lại.',
      ),
    ).toBeTruthy();
  });

  it.each(['event', 'drip'] as const)(
    'saves the exact %s create body without broadcast fields',
    async (kind) => {
      const calls = setup();
      renderScreen(<CampaignWizard me={owner} />);
      await toEnd(kind);
      fill(screen.getByLabelText('Ngày kết thúc'), END);
      await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
      await screen.findByText('Đã lưu nháp.');
      expect(
        calls.filter((c) => c.path === '/campaigns' && c.method === 'POST').map((c) => c.body),
      ).toEqual([expectedBody(kind)]);
      if (kind === 'event') {
        fill(screen.getByLabelText('Ngày kết thúc'), '2027-02-26');
        await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
        await screen.findByText('Đã lưu nháp.');
        expect(calls.filter((c) => c.method === 'PATCH').map((c) => c.body)).toEqual([
          { version: 1, endsAt: '2027-02-26T16:59:00.000Z' },
        ]);
      }
    },
  );

  it('keeps all entered data after a 422 STEPS_INVALID response and lets saving retry', async () => {
    const calls = setup(() => problem(422, 'STEPS_INVALID'));
    renderScreen(<CampaignWizard me={owner} />);
    await toEnd('drip');
    fill(screen.getByLabelText('Ngày kết thúc'), END);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    const error = await screen.findByText('Chuỗi cần 2–5 bước, cách 0–60 ngày.');
    expect(error.closest('[role="alert"]')).toBeTruthy();
    await heading('Nội dung');
    expect(texts().map((field) => field.value)).toEqual([MESSAGE, 'Tin sau']);
    await next();
    await heading('Lịch gửi');
    expect(screen.getByLabelText<HTMLInputElement>('Ngày kết thúc').value).toBe(END);
    await userEvent.click(screen.getByRole('button', { name: 'Lưu nháp' }));
    await screen.findByText('Chuỗi cần 2–5 bước, cách 0–60 ngày.');
    await heading('Nội dung');
    expect(texts().map((field) => field.value)).toEqual([MESSAGE, 'Tin sau']);
    expect(
      calls.filter((c) => c.path === '/campaigns' && c.method === 'POST').map((c) => c.body),
    ).toEqual([expectedBody('drip'), expectedBody('drip')]);
  });

  it('appends the four exact continuous guardrails after the existing rules with no input', async () => {
    setup();
    const view = renderScreen(<CampaignWizard me={owner} />);
    await toEnd('drip');
    fill(screen.getByLabelText('Ngày kết thúc'), END);
    await next();
    await heading('Hàng rào an toàn');
    const list = screen.getByRole('list', { name: 'Hàng rào an toàn' });
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(10);
    expect(items.slice(-4).map((item) => item.textContent)).toEqual(guardrails);
    expect(view.container.querySelectorAll('input, textarea, select')).toHaveLength(0);
  });

  it('gives reactivation one message box and ignores unrelated errors in both new steps', () => {
    const continuous = emptyContinuous('reactivation');
    const errors: WizardError[] = ['name', 'account', 'startMissing', 'delayInvalid'];
    renderScreen(
      <>
        <WizardStepSequence continuous={continuous} dispatch={vi.fn()} errors={errors} />
        <WizardStepEndDate
          continuous={continuous}
          dispatch={vi.fn()}
          errors={errors}
          nowMs={Date.now()}
        />
      </>,
    );
    expect(texts()).toHaveLength(1);
    expect(screen.queryByRole('spinbutton')).toBeNull();
    expect(screen.queryByRole('button', { name: '+ Thêm bước' })).toBeNull();
    expect(screen.queryAllByRole('alert')).toHaveLength(0);
    expect(texts()[0]?.getAttribute('aria-invalid')).toBeNull();
    expect(screen.getByLabelText('Ngày kết thúc').getAttribute('aria-invalid')).toBeNull();
  });
});
