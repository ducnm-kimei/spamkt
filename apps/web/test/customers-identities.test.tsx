// @vitest-environment jsdom
// S3-18e; US-CUS-04, US-CUS-05; brainstorm §3.7; invariants 2, 5, 7: phone identities on the
// profile. Zalo identities are read-only; a taken phone never names the other profile in the
// sentence (the pair comes from the duplicates route, scoped and masked by the API).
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
const OTHER = uid(71);
const PHONE_ID = uid(91);
const OTHER_NAME = 'Trần Khách Khác';
const OTHER_PHONE = '09xx xxx 999';
const profile = (over: Record<string, unknown> = {}) => ({
  id: ID,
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
  identities: [
    {
      kind: 'zalo',
      id: uid(90),
      channelAccountId: uid(40),
      channelAccountName: 'Q1',
      zaloName: 'A',
    },
    { kind: 'phone', id: PHONE_ID, phone: '09xx xxx 567' },
  ],
  conversations: [],
  canEdit: true,
  canRevealPhone: false,
  ...over,
});
const pair = {
  reason: 'phone',
  customers: [
    {
      id: ID,
      name: 'Nguyễn Thu Hà',
      phone: '09xx xxx 567',
      primaryBranch: { id: uid(2), name: 'Cơ sở Q1' },
      version: 3,
    },
    {
      id: OTHER,
      name: OTHER_NAME,
      phone: OTHER_PHONE,
      primaryBranch: { id: uid(2), name: 'Cơ sở Q1' },
      version: 8,
    },
  ],
};

function setup(
  options: {
    summary?: () => Response;
    phones?: (c: Call) => Response;
    duplicates?: unknown[];
  } = {},
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path.startsWith(`/customers/${ID}/phones`)) {
      return options.phones?.(c) ?? json(profile(), c.method === 'POST' ? 201 : 200);
    }
    if (c.path === '/customers/duplicates') return json({ items: options.duplicates ?? [] });
    if (c.path === `/customers/${ID}`) return options.summary?.() ?? json(profile());
    if (c.path === `/customers/${ID}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: [] });
    return undefined;
  });
}
const render = async () => {
  renderScreen(<CustomerProfile id={ID} />);
  await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
};
const card = () => screen.getByRole('heading', { name: 'Định danh' }).closest('section, div')!;

describe('phone identities', () => {
  it('canEdit false: no add/change/remove button and no duplicates call', async () => {
    const calls = setup({ summary: () => json(profile({ canEdit: false })) });
    await render();
    expect(screen.queryByRole('button', { name: 'Thêm SĐT' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Đổi' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gỡ' })).toBeNull();
    expect(calls.some((c) => c.path === '/customers/duplicates')).toBe(false);
  });

  it('adds a phone with POST /phones { phone }', async () => {
    const calls = setup();
    await render();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm SĐT' }));
    await userEvent.type(screen.getByLabelText('Số điện thoại mới'), ' 0912345678 ');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe(`/customers/${ID}/phones`);
    expect(post?.body).toEqual({ phone: '0912345678' });
  });

  it('changes a phone with PUT /phones/{identityId}', async () => {
    const calls = setup();
    await render();
    await userEvent.click(screen.getByRole('button', { name: 'Đổi' }));
    await userEvent.type(screen.getByLabelText('Số điện thoại mới'), '0987654321');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PUT')).toBe(true));
    const put = calls.find((c) => c.method === 'PUT');
    expect(put?.path).toBe(`/customers/${ID}/phones/${PHONE_ID}`);
    expect(put?.body).toEqual({ phone: '0987654321' });
  });

  it('removes a phone only after the confirmation', async () => {
    const calls = setup({ phones: () => new Response(null, { status: 204 }) });
    await render();
    await userEvent.click(screen.getByRole('button', { name: 'Gỡ' }));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    const dialog = await screen.findByRole('dialog', {
      name: 'Gỡ số điện thoại này khỏi hồ sơ?',
    });
    await userEvent.click(within(dialog).getByRole('button', { name: 'Gỡ số' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'DELETE')).toBe(true));
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe(
      `/customers/${ID}/phones/${PHONE_ID}`,
    );
  });

  it('409 PHONE_EXISTS: own sentence, then the pairs of this profile, no other name in it', async () => {
    const calls = setup({
      phones: () => problem(409, 'PHONE_EXISTS'),
      duplicates: [pair],
    });
    await render();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm SĐT' }));
    await userEvent.type(screen.getByLabelText('Số điện thoại mới'), '0999999999');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    const sentence = await screen.findByText('SĐT này đã có ở hồ sơ khác.');
    await waitFor(() =>
      expect(
        calls.some((c) => c.path === '/customers/duplicates' && c.search === `?customerId=${ID}`),
      ).toBe(true),
    );
    const notice = sentence.closest('[role]')!;
    expect(notice.textContent).not.toContain(OTHER_NAME);
    expect(notice.textContent).not.toContain(OTHER_PHONE);
    expect(await within(notice as HTMLElement).findByRole('button', { name: 'Gộp…' })).toBeTruthy();
    expect(
      within(notice as HTMLElement)
        .getByRole('link', { name: 'Mở hồ sơ' })
        .getAttribute('href'),
    ).toBe(`/khach-hang/${OTHER}`);
  });

  it.each([
    ['PHONE_LIMIT_REACHED', 409, 'Mỗi khách tối đa 5 số điện thoại.'],
    ['BAD_REQUEST', 400, 'Số điện thoại không hợp lệ.'],
  ])('%s says its own sentence', async (code, status, sentence) => {
    setup({ phones: () => problem(status, code) });
    await render();
    await userEvent.click(screen.getByRole('button', { name: 'Thêm SĐT' }));
    await userEvent.type(screen.getByLabelText('Số điện thoại mới'), '0999999999');
    await userEvent.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText(sentence)).toBeTruthy();
  });

  it('two Zalo identities on two accounts: read-only, no merge button, no action on them', async () => {
    setup({
      summary: () =>
        json(
          profile({
            identities: [
              {
                kind: 'zalo',
                id: uid(90),
                channelAccountId: uid(40),
                channelAccountName: 'Q1',
                zaloName: 'A',
              },
              {
                kind: 'zalo',
                id: uid(92),
                channelAccountId: uid(41),
                channelAccountName: 'Q2',
                zaloName: 'A',
              },
            ],
          }),
        ),
    });
    await render();
    expect(screen.getByText(/Zalo · Q2/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /^Gộp/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Đổi' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Gỡ' })).toBeNull();
    expect(card()).toBeTruthy();
  });
});
