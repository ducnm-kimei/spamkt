// @vitest-environment jsdom
// S3-18e; US-CUS-05; brainstorm §3.7; invariants 2, 3, 5, 7: the merge dialog. Two steps (dialog,
// then a confirmation); the versions come from the duplicate pair; errors use fixed sentences.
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

const replace = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/khach-hang',
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

beforeEach(() => {
  polyfillDialog();
  replace.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const me = { ...ownerMe, permissions: { 'customer.view': SCOPE, 'customer.edit': SCOPE } };
const A = uid(70);
const B = uid(71);
const profile = {
  id: A,
  mergedFromId: null,
  version: 3,
  fullName: 'Nguyễn Thu Hà',
  displayName: 'Thu Hà',
  phone: '09xx xxx 567',
  birthDate: null,
  gender: 'female',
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
};
const side = (id: string, name: string | null, version: number) => ({
  id,
  name,
  phone: '09xx xxx 567',
  primaryBranch: { id: uid(2), name: 'Cơ sở Q1' },
  version,
});
const pair = {
  reason: 'phone',
  customers: [side(A, 'Nguyễn Thu Hà', 3), { ...side(B, 'Trần Khách', 8), primaryBranch: null }],
};

function setup(merge?: (c: Call) => Response) {
  return mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/customers/duplicates') return json({ items: [pair] });
    if (c.path.endsWith('/merge'))
      return merge?.(c) ?? json({ ...profile, id: c.path.split('/')[2] });
    if (c.path === `/customers/${A}`) return json(profile);
    if (c.path === `/customers/${A}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: [] });
    return undefined;
  });
}
const openMerge = async () => {
  renderScreen(<CustomerProfile id={A} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Gộp hồ sơ…' }));
  return screen.findByRole('dialog', { name: 'Gộp hồ sơ' });
};
const confirm = async (dialog: HTMLElement) => {
  await userEvent.click(within(dialog).getByRole('button', { name: 'Gộp hồ sơ' }));
  const sure = await screen.findByRole('dialog', { name: 'Gộp hai hồ sơ này?' });
  await userEvent.click(within(sure).getByRole('button', { name: 'Gộp' }));
};
const mergeCalls = (calls: Call[]) => calls.filter((c) => c.path.endsWith('/merge'));

describe('merge dialog', () => {
  it('renders a side without a primary branch', async () => {
    setup();
    const dialog = await openMerge();
    expect(within(dialog).getByText('Trần Khách')).toBeTruthy();
  });

  it('shows both sides, keeps the open profile by default and warns it is final', async () => {
    setup();
    const dialog = await openMerge();
    expect(within(dialog).getByText('Trần Khách')).toBeTruthy();
    expect(within(dialog).getAllByRole('radio')).toHaveLength(2);
    expect((within(dialog).getAllByRole('radio')[0] as HTMLInputElement).checked).toBe(true);
    expect(within(dialog).getByText(/Không hoàn tác được/)).toBeTruthy();
  });

  it('keeping the open profile merges B into A with the pair versions, after two steps', async () => {
    const calls = setup();
    const dialog = await openMerge();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gộp hồ sơ' }));
    expect(mergeCalls(calls)).toHaveLength(0);
    const sure = await screen.findByRole('dialog', { name: 'Gộp hai hồ sơ này?' });
    await userEvent.click(within(sure).getByRole('button', { name: 'Gộp' }));
    await waitFor(() => expect(mergeCalls(calls)).toHaveLength(1));
    expect(mergeCalls(calls)[0]).toMatchObject({
      path: `/customers/${A}/merge`,
      body: { mergedCustomerId: B, keptVersion: 3, mergedVersion: 8 },
    });
    await waitFor(() => expect(replace).toHaveBeenCalledWith(`/khach-hang/${A}`));
    expect(await screen.findByText('Đã gộp hồ sơ.')).toBeTruthy();
  });

  it('keeping the other profile swaps the path and the versions', async () => {
    const calls = setup();
    const dialog = await openMerge();
    await userEvent.click(within(dialog).getAllByRole('radio')[1]!);
    await confirm(dialog);
    await waitFor(() => expect(mergeCalls(calls)).toHaveLength(1));
    expect(mergeCalls(calls)[0]).toMatchObject({
      path: `/customers/${B}/merge`,
      body: { mergedCustomerId: A, keptVersion: 8, mergedVersion: 3 },
    });
    await waitFor(() => expect(replace).toHaveBeenCalledWith(`/khach-hang/${B}`));
  });

  it.each([
    [422, 'MERGE_NOT_DUPLICATE', 'Hai hồ sơ này không có ghi nhận trùng số điện thoại.'],
    [422, 'MERGE_CROSS_BRANCH', 'Bạn cần quyền sửa khách ở mọi cơ sở của hai hồ sơ.'],
    [404, 'NOT_FOUND', 'Không tìm thấy hồ sơ trong phạm vi của bạn.'],
  ])('%i %s shows its own sentence and does not navigate', async (status, code, sentence) => {
    setup(() => problem(status, code));
    const dialog = await openMerge();
    await confirm(dialog);
    expect(await screen.findByText(sentence)).toBeTruthy();
    expect(replace).not.toHaveBeenCalled();
  });

  it('409 closes both dialogs with the reload sentence; reopening reads the refreshed pair', async () => {
    const calls = setup(() => problem(409, 'VERSION_CONFLICT'));
    const dialog = await openMerge();
    await confirm(dialog);
    expect(await screen.findByText('Một trong hai hồ sơ vừa thay đổi. Hãy tải lại.')).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Gộp hồ sơ' })).toBeNull());
    expect(screen.queryByRole('dialog', { name: 'Gộp hai hồ sơ này?' })).toBeNull();
    expect(replace).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/customers/duplicates').length).toBeGreaterThan(1),
    );
  });
});
