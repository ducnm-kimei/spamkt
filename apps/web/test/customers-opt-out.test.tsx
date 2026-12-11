// @vitest-environment jsdom
// S6-14a; invariant 6: the opt-out label, menu and dialog on the profile. The server enforces.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomerProfile } from '../components/customers/customer-profile';
import {
  json,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/khach-hang',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
beforeEach(() => polyfillDialog());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const me = {
  ...ownerMe,
  permissions: { 'customer.view': SCOPE, 'customer.edit': SCOPE },
};
const ID = uid(70);
const profile = (over: Record<string, unknown> = {}) => ({
  id: ID,
  mergedFromId: null,
  version: 3,
  fullName: 'Nguyễn Thu Hà',
  displayName: 'Thu Hà',
  phone: '09xx xxx 567',
  birthDate: null,
  gender: 'unknown',
  address: null,
  source: 'zalo',
  tier: 'loyal',
  stage: 'consulting',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
  primaryBranch: { id: uid(2), name: 'Cơ sở Q1' },
  assignees: [],
  tags: [],
  customFields: {},
  identities: [],
  conversations: [],
  canEdit: true,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
  ...over,
});
const OUT = 'Khách từ chối nhận tin';
const IN = 'Khách đồng ý nhận lại';
const BADGE = 'Không nhận campaign';

function setup(
  summary: Record<string, unknown>,
  write?: (c: Call) => Response | Promise<Response>,
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === `/customers/${ID}/opt-out` || c.path === `/customers/${ID}/opt-in`)
      return write?.(c) ?? json(profile({ optedOut: c.path.endsWith('opt-out') }));
    if (c.path === `/customers/${ID}`) return json(summary);
    if (c.path === `/customers/${ID}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: [] });
    return undefined;
  });
}
const posts = (calls: Call[]) => calls.filter((c) => c.method === 'POST');
async function openDialog(name: string) {
  renderScreen(<CustomerProfile id={ID} />);
  await userEvent.click(await screen.findByRole('button', { name }));
  return screen.findByRole('dialog');
}
const confirm = (dialog: HTMLElement) =>
  userEvent.click(within(dialog).getByRole('button', { name: 'Xác nhận' }));

describe('opt-out on the profile', () => {
  it('canEdit, not opted out: the button, no badge', async () => {
    setup(profile());
    renderScreen(<CustomerProfile id={ID} />);
    expect(await screen.findByRole('button', { name: OUT })).toBeTruthy();
    expect(screen.queryByText(BADGE)).toBeNull();
  });

  it('opted out by keyword: badge, hint and the opt-in button', async () => {
    setup(profile({ optedOut: true, optOutSource: 'customer_keyword' }));
    renderScreen(<CustomerProfile id={ID} />);
    expect(await screen.findByRole('button', { name: IN })).toBeTruthy();
    expect(screen.getByText(BADGE)).toBeTruthy();
    expect(screen.getByText('Khách đã nhắn từ khóa dừng nhận tin.')).toBeTruthy();
  });

  it('canEdit false and opted out: badge, no button', async () => {
    setup(profile({ canEdit: false, optedOut: true, optOutSource: 'staff' }));
    renderScreen(<CustomerProfile id={ID} />);
    expect(await screen.findByText(BADGE)).toBeTruthy();
    expect(screen.queryByRole('button', { name: IN })).toBeNull();
    expect(screen.queryByRole('button', { name: OUT })).toBeNull();
  });

  it('canEdit false and not opted out: neither', async () => {
    setup(profile({ canEdit: false }));
    renderScreen(<CustomerProfile id={ID} />);
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(screen.queryByText(BADGE)).toBeNull();
    expect(screen.queryByRole('button', { name: OUT })).toBeNull();
  });

  it('confirming opt-out posts once and shows the badge', async () => {
    const calls = setup(profile());
    const dialog = await openDialog(OUT);
    await confirm(dialog);
    expect(await screen.findByText(BADGE)).toBeTruthy();
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.path).toBe(`/customers/${ID}/opt-out`);
    expect(posts(calls)[0]?.body).toEqual({ reasonCode: 'customer_request' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opt-in defaults to "Khách yêu cầu" and sends the picked reason', async () => {
    const calls = setup(profile({ optedOut: true, optOutSource: 'staff' }));
    const dialog = await openDialog(IN);
    expect(
      (within(dialog).getByRole('radio', { name: 'Khách yêu cầu' }) as HTMLInputElement).checked,
    ).toBe(true);
    await userEvent.click(within(dialog).getByRole('radio', { name: 'Ghi nhầm trước đó' }));
    await confirm(dialog);
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]?.path).toBe(`/customers/${ID}/opt-in`);
    expect(posts(calls)[0]?.body).toEqual({ reasonCode: 'entered_by_mistake' });
  });

  it('403 keeps the dialog open with a fixed sentence and the badge unchanged', async () => {
    setup(profile(), () => problem(403, 'PERMISSION_DENIED'));
    const dialog = await openDialog(OUT);
    await confirm(dialog);
    expect((await within(dialog).findByRole('alert')).textContent).toMatch(
      /(^|\s)Bạn không có quyền sửa khách này\.$/,
    );
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.queryByText(BADGE)).toBeNull();
  });

  it.each([
    [404, 'NOT_FOUND', 'Không tìm thấy hồ sơ khách.'],
    [500, 'INTERNAL', 'Chưa lưu được. Thử lại sau.'],
  ])('%i shows a fixed sentence', async (status, code, text) => {
    setup(profile(), () => problem(status, code));
    const dialog = await openDialog(OUT);
    await confirm(dialog);
    const alert = (await within(dialog).findByRole('alert')).textContent ?? '';
    expect(alert.endsWith(text)).toBe(true);
    expect(alert.replace(/^!\s*/, '')).toBe(text);
  });

  it('a double click while pending posts once', async () => {
    let release: (r: Response) => void = () => undefined;
    const calls = setup(profile(), () => new Promise<Response>((resolve) => (release = resolve)));
    const dialog = await openDialog(OUT);
    const button = within(dialog).getByRole('button', { name: 'Xác nhận' });
    await userEvent.click(button);
    await userEvent.click(button);
    expect(posts(calls)).toHaveLength(1);
    release(json(profile({ optedOut: true })));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('"Hủy" makes no call', async () => {
    const calls = setup(profile());
    const dialog = await openDialog(OUT);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Hủy' }));
    expect(posts(calls)).toHaveLength(0);
  });
});
