// @vitest-environment jsdom
// S6-14b: Settings -> Campaign. Display only; the server enforces bounds, plan and permission.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CampaignSettingsPage } from '../components/settings/campaign/campaign-settings-page';
import { json, mockApi, ownerMe, problem, renderScreen, type Call } from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/cai-dat/campaign',
}));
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

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (...keys: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(keys.map((key) => [key, SCOPE])),
});
const settings = (over: Record<string, unknown> = {}) => ({
  sendWindowStart: '08:00',
  sendWindowEnd: '20:00',
  maxPerCustomer7d: 2,
  autoPauseErrorPct: 10,
  approvalRequired: true,
  unfriendedLimit: { perHour: 150, perDay: 100_000 },
  ...over,
});
function setup(
  options: { me?: unknown; get?: () => Response; patch?: (c: Call) => Response } = {},
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? meWith('tenant.settings'));
    if (c.path === '/tenant/campaign' && c.method === 'PATCH')
      return options.patch?.(c) ?? json(settings({ ...c.body }));
    if (c.path === '/tenant/campaign') return options.get?.() ?? json(settings());
    return undefined;
  });
}
const patches = (calls: Call[]) => calls.filter((c) => c.method === 'PATCH');
const field = async (name: string) => (await screen.findByLabelText(name)) as HTMLSelectElement;
const count = (el: HTMLSelectElement) => el.querySelectorAll('option').length;

describe('campaign settings page', () => {
  it('shows the server values with the option counts', async () => {
    setup();
    renderScreen(<CampaignSettingsPage />);
    const [start, end, per, pct] = [
      await field('Từ'),
      await field('Đến'),
      await field('Tối đa mỗi khách'),
      await field('Tự tạm dừng khi lỗi hoặc không rõ kết quả vượt'),
    ];
    expect([start.value, end.value, per.value, pct.value]).toEqual(['08:00', '20:00', '2', '10']);
    expect([count(start), count(end), count(per), count(pct)]).toEqual([24, 26, 2, 6]);
  });

  it('saves only the changed key and toasts', async () => {
    const calls = setup();
    renderScreen(<CampaignSettingsPage />);
    await userEvent.selectOptions(
      await field('Tự tạm dừng khi lỗi hoặc không rõ kết quả vượt'),
      '7',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect(await screen.findByText('Đã lưu')).toBeTruthy();
    expect(patches(calls)).toHaveLength(1);
    expect(patches(calls)[0]!.body).toEqual({ autoPauseErrorPct: 7 });
  });

  it('does not send when nothing changed', async () => {
    const calls = setup();
    renderScreen(<CampaignSettingsPage />);
    await field('Từ');
    const save = screen.getByRole('button', { name: 'Lưu thay đổi' });
    expect(save.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(save);
    expect(patches(calls)).toHaveLength(0);
  });

  it('moves the end when the start passes it', async () => {
    setup({ get: () => json(settings({ sendWindowEnd: '19:00' })) });
    renderScreen(<CampaignSettingsPage />);
    await userEvent.selectOptions(await field('Từ'), '19:30');
    const end = await field('Đến');
    expect(end.value).toBe('20:00');
    expect([...end.querySelectorAll('option')].map((o) => o.value)).toEqual([
      '20:00',
      '20:30',
      '21:00',
    ]);
  });

  it('shows a 422 and keeps the draft', async () => {
    setup({ patch: () => problem(422, 'CAMPAIGN_SETTINGS_INVALID') });
    renderScreen(<CampaignSettingsPage />);
    await userEvent.selectOptions(
      await field('Tự tạm dừng khi lỗi hoặc không rõ kết quả vượt'),
      '6',
    );
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Giá trị nằm ngoài phạm vi cho phép');
    expect((await field('Tự tạm dừng khi lỗi hoặc không rõ kết quả vượt')).value).toBe('6');
  });

  it('shows a 403 on save', async () => {
    setup({ patch: () => problem(403, 'PERMISSION_DENIED') });
    renderScreen(<CampaignSettingsPage />);
    await userEvent.selectOptions(await field('Tối đa mỗi khách'), '1');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }));
    expect((await screen.findByRole('alert')).textContent).toContain(
      'Bạn không có quyền đổi cài đặt này.',
    );
  });

  it('shows the plan notice when Campaign is disabled', async () => {
    setup({ get: () => problem(403, 'CAMPAIGN_DISABLED') });
    renderScreen(<CampaignSettingsPage />);
    expect(
      await screen.findByText('Gói hiện tại chưa có tính năng Campaign. Liên hệ để nâng gói.'),
    ).toBeTruthy();
    expect(screen.queryByRole('combobox')).toBeNull();
  });

  it('without tenant.settings: 403 page and no request to the endpoint', async () => {
    const calls = setup({ me: meWith('campaign.approve') });
    renderScreen(<CampaignSettingsPage />);
    await waitFor(() => expect(calls.some((c) => c.path === '/me')).toBe(true));
    await waitFor(() => expect(screen.queryByLabelText('Từ')).toBeNull());
    expect(calls.some((c) => c.path === '/tenant/campaign')).toBe(false);
  });

  it('the approval switch is on and does nothing', async () => {
    const calls = setup();
    renderScreen(<CampaignSettingsPage />);
    await field('Từ');
    const sw = screen.getByRole('switch');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    expect(sw.getAttribute('aria-disabled')).toBe('true');
    await userEvent.click(sw);
    expect(patches(calls)).toHaveLength(0);
    expect(screen.getByText('Hiện chưa thể tắt bước duyệt.')).toBeTruthy();
  });

  it('the limits card is read-only', async () => {
    setup();
    renderScreen(<CampaignSettingsPage />);
    const card = (
      await screen.findByRole('heading', { name: 'Hạn mức mỗi tài khoản Zalo' })
    ).closest('div')!.parentElement!;
    expect(
      within(card).getByText('Khách chưa kết bạn: tối đa 150 tin/giờ, không giới hạn theo ngày.'),
    ).toBeTruthy();
    const note = within(card).getByText(/chỉ để xem/);
    expect(note.textContent).toMatch(/cách nhau ít nhất 2 giây/);
    expect(note.textContent).not.toMatch(/PoC/);
    expect(card.querySelector('input,select,button')).toBeNull();
  });

  it('keeps a server start that is off the grid', async () => {
    setup({ get: () => json(settings({ sendWindowStart: '08:15' })) });
    renderScreen(<CampaignSettingsPage />);
    const start = await field('Từ');
    expect(start.value).toBe('08:15');
    expect(count(start)).toBe(25);
  });

  it('uses a path present in the generated schema', () => {
    const schema = readFileSync(resolve(import.meta.dirname, '../lib/api/schema.d.ts'), 'utf8');
    expect(schema).toContain("'/tenant/campaign':");
  });
});
