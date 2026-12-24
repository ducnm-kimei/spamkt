// @vitest-environment jsdom
// S3-18d; US-CUS-02, US-CUS-03; brainstorm §3.6; invariants 2, 3, 7: the editable overview. The
// body carries the version and the changed keys only; error sentences never repeat a value.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, screen, waitFor, within } from '@testing-library/react';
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
const meWith = (...keys: string[]) => ({
  ...ownerMe,
  permissions: Object.fromEntries(keys.map((key) => [key, SCOPE])),
});
const editor = meWith('customer.view', 'customer.edit');
const ID = uid(70);
const SECRET = 'Giá-trị-riêng-tư';
const profile = (over: Record<string, unknown> = {}) => ({
  id: ID,
  mergedFromId: null,
  version: 3,
  fullName: 'Nguyễn Thu Hà',
  displayName: 'Thu Hà',
  phone: '09xx xxx 567',
  birthDate: '1990-05-07',
  gender: 'female',
  address: '12 Lê Lợi',
  source: 'zalo',
  tier: 'loyal',
  stage: 'consulting',
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-02T00:00:00.000Z',
  assignees: [],
  tags: [{ id: uid(80), name: 'VIP', color: 'rose', archived: false }],
  customFields: { skin_kind: 'dầu' },
  identities: [],
  conversations: [],
  canEdit: true,
  avatarUrl: null,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
  ...over,
});
const DEFS = [
  {
    id: uid(101),
    key: 'skin_kind',
    label: 'Loại da',
    type: 'select',
    options: ['dầu', 'nhạy cảm'],
    sortOrder: 1,
    archived: false,
    version: 1,
  },
];

function setup(
  options: { me?: unknown; summary?: () => Response; patch?: (c: Call) => Response } = {},
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? editor);
    if (c.path === `/customers/${ID}` && c.method === 'PATCH')
      return options.patch?.(c) ?? json(profile({ version: 4 }));
    if (c.path === `/customers/${ID}`) return options.summary?.() ?? json(profile());
    if (c.path === `/customers/${ID}/timeline`) return json({ items: [], nextCursor: null });
    if (c.path === '/customer-fields') return json({ items: DEFS });
    return undefined;
  });
}
const open = async () => {
  renderScreen(<CustomerProfile id={ID} />);
  await userEvent.click(await screen.findByRole('button', { name: 'Chỉnh sửa' }));
  return screen.findByRole('dialog', { name: 'Sửa thông tin khách hàng' });
};

describe('edit profile', () => {
  it('canEdit false: no edit button and no tag editor button', async () => {
    setup({ summary: () => json(profile({ canEdit: false })) });
    renderScreen(<CustomerProfile id={ID} />);
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(screen.queryByRole('button', { name: 'Chỉnh sửa' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Đổi nhãn' })).toBeNull();
  });

  it('a profile the API marks editable shows the button and the tag editor', async () => {
    setup();
    renderScreen(<CustomerProfile id={ID} />);
    expect(await screen.findByRole('button', { name: 'Chỉnh sửa' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Đổi nhãn' })).toBeTruthy();
  });

  it('a doctor without customer.edit sees the server flag, no button', async () => {
    setup({ me: meWith('customer.view'), summary: () => json(profile({ canEdit: false })) });
    renderScreen(<CustomerProfile id={ID} />);
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(screen.queryByRole('button', { name: 'Chỉnh sửa' })).toBeNull();
  });

  it('sends the version and only the changed name', async () => {
    const calls = setup();
    const dialog = await open();
    const name = within(dialog).getByLabelText('Họ tên');
    await userEvent.clear(name);
    await userEvent.type(name, 'Hà Nguyễn');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      version: 3,
      fullName: 'Hà Nguyễn',
    });
  });

  it('sends the customer code when entered', async () => {
    const calls = setup();
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText('Mã khách hàng'), 'KH-09');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({
      version: 3,
      customerCode: 'KH-09',
    });
  });

  it('makes no call when nothing changed', async () => {
    const calls = setup();
    const dialog = await open();
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('409 VERSION_CONFLICT says so and "Tải lại" reads the profile again', async () => {
    const calls = setup({ patch: () => problem(409, 'VERSION_CONFLICT') });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText('Địa chỉ'), ' B');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Hồ sơ vừa được người khác sửa.')).toBeTruthy();
    const before = calls.filter((c) => c.path === `/customers/${ID}` && c.method === 'GET').length;
    await act(async () => {
      await userEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    });
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path === `/customers/${ID}` && c.method === 'GET').length,
      ).toBeGreaterThan(before),
    );
    expect(screen.getByRole('dialog', { name: 'Sửa thông tin khách hàng' })).toBeTruthy();
  });

  it('a customer without a name can change the stage alone', async () => {
    const calls = setup({ summary: () => json(profile({ fullName: null })) });
    renderScreen(<CustomerProfile id={ID} />);
    await userEvent.click(await screen.findByRole('button', { name: 'Chỉnh sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa thông tin khách hàng' });
    await userEvent.selectOptions(within(dialog).getByLabelText('Giai đoạn'), 'booked');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual({ version: 3, stage: 'booked' });
  });

  it('erasing an existing name is refused without a call', async () => {
    const calls = setup();
    const dialog = await open();
    await userEvent.clear(within(dialog).getByLabelText('Họ tên'));
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Hãy nhập họ tên khách hàng.')).toBeTruthy();
    expect(calls.some((c) => c.method === 'PATCH')).toBe(false);
  });

  it('a background refetch keeps what is typed; "Tải lại" takes the server values', async () => {
    let current = profile();
    const calls = setup({
      summary: () => json(current),
      patch: () => problem(409, 'VERSION_CONFLICT'),
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    renderScreen(<CustomerProfile id={ID} />, client);
    await userEvent.click(await screen.findByRole('button', { name: 'Chỉnh sửa' }));
    const dialog = await screen.findByRole('dialog', { name: 'Sửa thông tin khách hàng' });
    await userEvent.type(within(dialog).getByLabelText('Địa chỉ'), ' tầng 2');
    current = profile({ version: 4, address: 'Địa chỉ mới' });
    await act(() => client.invalidateQueries({ queryKey: ['inbox', 'customer', ID] }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === 'GET' && c.path === `/customers/${ID}`).length,
      ).toBeGreaterThan(1),
    );
    expect((within(dialog).getByLabelText('Địa chỉ') as HTMLInputElement).value).toBe(
      '12 Lê Lợi tầng 2',
    );
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    await screen.findByText('Hồ sơ vừa được người khác sửa.');
    expect(calls.find((c) => c.method === 'PATCH')?.body).toMatchObject({ version: 4 });
    await userEvent.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() =>
      expect((within(dialog).getByLabelText('Địa chỉ') as HTMLInputElement).value).toBe(
        'Địa chỉ mới',
      ),
    );
  });

  it('409 CUSTOMER_MERGED asks for a reload', async () => {
    setup({ patch: () => problem(409, 'CUSTOMER_MERGED') });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText('Địa chỉ'), ' B');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Hồ sơ đã được gộp. Tải lại.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tải lại' })).toBeTruthy();
  });

  it('400 CUSTOM_FIELD_INVALID shows a generic sentence and never the value', async () => {
    setup({ patch: () => problem(400, 'CUSTOM_FIELD_INVALID') });
    const dialog = await open();
    await userEvent.selectOptions(within(dialog).getByLabelText('Loại da'), 'nhạy cảm');
    await userEvent.type(within(dialog).getByLabelText('Địa chỉ'), SECRET);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Giá trị trường tuỳ biến không hợp lệ.');
    expect(alert.textContent).not.toContain('nhạy cảm');
    expect(alert.textContent).not.toContain(SECRET);
  });

  it.each([403, 404])('%i says the user may not edit this profile', async (status) => {
    setup({ patch: () => problem(status, status === 404 ? 'NOT_FOUND' : 'FORBIDDEN') });
    const dialog = await open();
    await userEvent.type(within(dialog).getByLabelText('Địa chỉ'), ' B');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Bạn không có quyền sửa hồ sơ này.')).toBeTruthy();
  });
});

describe('assignee link', () => {
  const conversations = [
    {
      id: uid(60),
      branchId: uid(2),
      channelAccountId: uid(40),
      lastMessageAt: '2026-11-01T00:00:00.000Z',
      status: 'open',
    },
    {
      id: uid(61),
      branchId: uid(2),
      channelAccountId: uid(40),
      lastMessageAt: '2026-11-05T00:00:00.000Z',
      status: 'open',
    },
  ];

  it.each([
    ['chat.assign and conversations', ['customer.view', 'chat.assign'], conversations, true],
    ['no chat.assign', ['customer.view'], conversations, false],
    ['no conversation', ['customer.view', 'chat.assign'], [], false],
  ])('%s', async (_name, keys, list, shown) => {
    setup({ me: meWith(...keys), summary: () => json(profile({ conversations: list })) });
    renderScreen(<CustomerProfile id={ID} />);
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    const link = screen.queryByRole('link', { name: 'Đổi trong hộp chat' });
    expect(link !== null).toBe(shown);
    if (shown) expect(link?.getAttribute('href')).toBe(`/hop-chat/${uid(61)}`);
  });
});
