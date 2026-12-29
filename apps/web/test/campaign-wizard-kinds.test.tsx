// @vitest-environment jsdom
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CampaignWizard } from '../components/campaign/campaign-wizard';
import { WizardStepContent } from '../components/campaign/wizard-step-content';
import { WizardStepSchedule } from '../components/campaign/wizard-step-schedule';
import type { components } from '../lib/api/schema';
import type { Me } from '../lib/auth/use-me';
import type { Campaign } from '../lib/campaign/model';
import { emptyWizardDraft, type WizardError } from '../lib/campaign/wizard';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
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
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'channel.view': ALL },
} as unknown as Me;
const manager = {
  ...managerMe,
  permissions: {
    ...managerMe.permissions,
    'campaign.create': { ...ALL, all: false, branchIds: [uid(2)] },
    'channel.view': { ...ALL, all: false, branchIds: [uid(2)] },
  },
} as unknown as Me;
const ACCOUNT = uid(10);
const servicePath = `/branches/${uid(2)}/services`;
const health = {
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
      statusChangedAt: '2026-11-20T03:00:00.000Z',
      statusReason: null,
      unconfirmed: false,
    },
  ],
  nextCursor: null,
  asOf: '2026-11-20T03:00:00.000Z',
};
function service(n: number, name: string): components['schemas']['BranchServiceItemDto'] {
  return {
    enabled: true,
    durationMinutes: null,
    cleanupMinutes: null,
    effectiveDurationMinutes: 60,
    effectiveCleanupMinutes: 5,
    service: {
      id: uid(n),
      name,
      imageUrl: null,
      hasImage: false,
      status: 'active',
      category: null,
      description: null,
      priceVnd: null,
      requiresDoctor: false,
      resourceKind: null,
      sortOrder: 0,
      durationMinutes: 60,
      cleanupMinutes: 5,
      version: 1,
      updatedAt: '2026-11-19T00:00:00Z',
    },
  };
}
const active = service(40, 'Chăm sóc da');
const archived = service(41, 'Dịch vụ lưu trữ');
archived.service.status = 'archived';
const disabled = { ...service(42, 'Dịch vụ không mở'), enabled: false };
function setup(
  services: Response | Promise<Response> = json({ items: [active, archived, disabled] }),
) {
  return mockApi((c) => {
    if (c.path === '/channel-accounts/health') return json(health);
    if (c.path === servicePath) return services;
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
    return undefined;
  });
}
const radio = (name: string) => screen.getByRole<HTMLInputElement>('radio', { name });
const allServices = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Mọi dịch vụ' });
async function chooseEvent() {
  await userEvent.click(radio('Theo sự kiện'));
  return screen.getByRole('group', { name: 'Kích hoạt' });
}
async function fillBasics() {
  await userEvent.type(screen.getByLabelText('Tên campaign'), 'Chăm sóc sau dịch vụ');
  await userEvent.selectOptions(await screen.findByLabelText('Tài khoản Zalo gửi'), ACCOUNT);
}

describe('campaign wizard kinds and triggers', () => {
  it('enables only available kinds and marks the remaining kinds as coming soon', () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    expect(radio('Gửi một lần').checked).toBe(true);
    expect(radio('Gửi một lần').disabled).toBe(false);
    expect(radio('Theo sự kiện').disabled).toBe(false);
    expect(radio('Chuỗi tin').disabled).toBe(false);
    expect(radio('Tái kích hoạt · Sắp có').disabled).toBe(true);
  });

  it.each(['ui', 'producer'] as const)('keeps continuous kinds unavailable without %s', (gate) => {
    if (gate === 'ui') flags.ui = false;
    else flags.triggers.clear();
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    for (const name of ['Theo sự kiện', 'Chuỗi tin', 'Tái kích hoạt']) {
      expect(radio(`${name} · Sắp có`).disabled).toBe(true);
    }
    expect(screen.queryByRole('group', { name: 'Kích hoạt' })).toBeNull();
  });

  it('shows the selected kind trigger options with unavailable triggers disabled', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    const group = await chooseEvent();
    const select = within(group).getByRole<HTMLSelectElement>('combobox', { name: 'Kích hoạt' });
    expect(select.value).toBe('appointment_completed');
    expect(
      within(select).getByRole<HTMLOptionElement>('option', { name: 'Sinh nhật · Sắp có' })
        .disabled,
    ).toBe(true);
    expect(
      within(select).getByRole<HTMLOptionElement>('option', { name: 'Khách mới · Sắp có' })
        .disabled,
    ).toBe(true);
    expect(within(select).queryByRole('option', { name: /Vào segment/ })).toBeNull();
    expect(allServices().checked).toBe(true);
    await userEvent.click(radio('Chuỗi tin'));
    expect(
      screen.getByRole<HTMLOptionElement>('option', { name: 'Vào segment · Sắp có' }).disabled,
    ).toBe(true);
  });

  it('lists only active enabled branch services and lets the user select them', async () => {
    const calls = setup();
    renderScreen(<CampaignWizard me={owner} />);
    await chooseEvent();
    await userEvent.click(allServices());
    const checkbox = await screen.findByRole<HTMLInputElement>('checkbox', { name: 'Chăm sóc da' });
    expect(screen.queryByRole('checkbox', { name: 'Dịch vụ lưu trữ' })).toBeNull();
    expect(screen.queryByRole('checkbox', { name: 'Dịch vụ không mở' })).toBeNull();
    expect(calls.some((c) => c.method === 'GET' && c.path === servicePath)).toBe(true);
    await userEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    await fillBasics();
    await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Đối tượng' })).toBeTruthy();
  });

  it('stays on step 1 and associates the empty service error with the checkboxes', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await chooseEvent();
    await userEvent.click(allServices());
    const checkbox = await screen.findByRole('checkbox', { name: 'Chăm sóc da' });
    await fillBasics();
    await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    const error = screen.getByText('Chọn ít nhất một dịch vụ hoặc Mọi dịch vụ.');
    expect(error.getAttribute('role')).toBe('alert');
    expect(checkbox.getAttribute('aria-invalid')).toBe('true');
    expect(checkbox.getAttribute('aria-describedby')).toBe(error.id);
    expect(screen.getByRole('heading', { level: 2, name: 'Loại & nơi gửi' })).toBeTruthy();
  });

  it('keeps all services usable when a manager cannot read the service list', async () => {
    setup(problem(403, 'FORBIDDEN'));
    renderScreen(<CampaignWizard me={manager} />);
    await chooseEvent();
    await userEvent.click(allServices());
    const notice = await screen.findByText(
      'Không tải được dịch vụ. Chọn Mọi dịch vụ hoặc thử lại sau.',
    );
    expect(notice.closest('[role="note"], [role="status"]')).toBeTruthy();
    expect(allServices().disabled).toBe(false);
    await userEvent.click(allServices());
    expect(allServices().checked).toBe(true);
    await fillBasics();
    await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    expect(await screen.findByRole('heading', { level: 2, name: 'Đối tượng' })).toBeTruthy();
  });

  it('renders a skeleton while services load and keeps all services usable', async () => {
    let release!: (response: Response) => void;
    setup(
      new Promise<Response>((resolve) => {
        release = resolve;
      }),
    );
    renderScreen(<CampaignWizard me={owner} />);
    await chooseEvent();
    await userEvent.click(allServices());
    expect(screen.getByRole('group', { name: 'Dịch vụ' }).getAttribute('aria-busy')).toBe('true');
    expect(allServices().disabled).toBe(false);
    release(json({ items: [active] }));
    expect(await screen.findByRole('checkbox', { name: 'Chăm sóc da' })).toBeTruthy();
  });

  it('validates zero delay and exposes the error on both delay controls', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    await chooseEvent();
    await fillBasics();
    const delay = screen.getByRole('spinbutton', { name: 'Độ trễ' });
    fireEvent.change(delay, { target: { value: '0' } });
    await userEvent.click(screen.getByRole('button', { name: 'Tiếp tục' }));
    const error = screen.getByText('Độ trễ từ 1 giờ đến 30 ngày.');
    expect(delay.getAttribute('aria-invalid')).toBe('true');
    expect(delay.getAttribute('aria-describedby')).toBe(error.id);
    const unit = screen.getByRole('combobox', { name: /Độ trễ/ });
    expect(unit.getAttribute('aria-invalid')).toBe('true');
    expect(unit.getAttribute('aria-describedby')).toBe(error.id);
    expect(screen.getByRole('heading', { level: 2, name: 'Loại & nơi gửi' })).toBeTruthy();
  });

  it('changes the controlled radio with ArrowDown', async () => {
    setup();
    renderScreen(<CampaignWizard me={owner} />);
    radio('Gửi một lần').focus();
    await userEvent.keyboard('{ArrowDown}');
    expect(radio('Theo sự kiện').checked).toBe(true);
    expect(radio('Gửi một lần').checked).toBe(false);
    expect(document.activeElement).toBe(radio('Theo sự kiện'));
    expect(screen.getByRole('group', { name: 'Kích hoạt' })).toBeTruthy();
  });

  it('locks all kind radios when editing an initial event campaign', () => {
    setup();
    const initial: Campaign = {
      id: uid(70),
      version: 1,
      name: 'Sau dịch vụ',
      branchId: uid(2),
      channelAccountId: ACCOUNT,
      channelAccountIds: [ACCOUNT],
      kind: 'event',
      trigger: { type: 'appointment_completed', serviceIds: null, delayMinutes: 1440 },
      segmentId: null,
      template: null,
      startsAt: null,
      status: 'draft',
      approvedAt: null,
      approvedBy: null,
      cancelledAt: null,
      completedAt: null,
      createdAt: '2026-11-20T03:00:00Z',
      createdBy: uid(1),
      editedSinceApproval: false,
      filterSnapshot: null,
      filterVersion: null,
      pauseReason: null,
      pausedAt: null,
      pausedBy: null,
      recipientCounts: { pending: 0, queued: 0, sent: 0, unknown: 0, failed: 0, skipped: 0 },
      rejectionReason: null,
      rulesSnapshot: null,
      updatedAt: '2026-11-20T03:00:00Z',
    };
    renderScreen(<CampaignWizard me={owner} initial={initial} />);
    expect(radio('Theo sự kiện').checked).toBe(true);
    for (const input of screen.getAllByRole<HTMLInputElement>('radio'))
      expect(input.disabled).toBe(true);
    expect(screen.getByRole('group', { name: 'Kích hoạt' })).toBeTruthy();
  });
});

describe.each(['content', 'schedule'] as const)('campaign wizard: %s error ownership', (step) => {
  it.each([true, false])('ignores unrelated errors (own error present: %s)', (hasOwnError) => {
    const errors: WizardError[] = [
      'servicesNone',
      'delayInvalid',
      'inactiveInvalid',
      'name',
      step === 'content' ? 'startMissing' : 'templateEmpty',
    ];
    if (hasOwnError) errors.push(step === 'content' ? 'templateEmpty' : 'startMissing');
    const draft = emptyWizardDraft(uid(2));
    const dispatch = vi.fn();
    renderScreen(
      step === 'content' ? (
        <WizardStepContent
          draft={draft}
          dispatch={dispatch}
          errors={errors}
          branchName="Cơ sở Q1"
          sampleName={null}
        />
      ) : (
        <WizardStepSchedule
          draft={draft}
          dispatch={dispatch}
          errors={errors}
          window={{ start: '08:00', end: '20:00' }}
          defaultWindow={false}
          nowMs={Date.parse('2026-12-01T01:00:00Z')}
        />
      ),
    );
    const alerts = screen.queryAllByRole('alert');
    expect(alerts.map((alert) => alert.textContent)).toEqual(
      hasOwnError
        ? [step === 'content' ? 'Nhập nội dung tin nhắn.' : 'Chọn ngày và giờ bắt đầu.']
        : [],
    );
    const fields =
      step === 'content'
        ? [screen.getByLabelText('Nội dung tin nhắn')]
        : [
            screen.getByLabelText('Ngày bắt đầu'),
            screen.getByLabelText('Giờ bắt đầu (giờ Việt Nam)'),
          ];
    for (const field of fields) {
      expect(field.getAttribute('aria-invalid')).toBe(hasOwnError ? 'true' : null);
      const describedBy = (field.getAttribute('aria-describedby') ?? '').split(' ').filter(Boolean);
      expect(describedBy.every((id) => document.getElementById(id) !== null)).toBe(true);
      for (const alert of alerts) expect(describedBy).toContain(alert.id);
    }
  });
});
