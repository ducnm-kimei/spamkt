// @vitest-environment jsdom
// S3-18c; US-CUS-02, US-CUS-04; brainstorm §3.4-3.6; invariants 2, 7: the customer profile shell,
// the audited phone reveal and the read-only overview. The API is a scripted fetch; no skin/health
// route is ever called from here and the full phone lives in component state only.
import { QueryClient } from '@tanstack/react-query';
import { act, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CustomerProfile } from '../components/customers/customer-profile';
import {
  json,
  mockApi,
  ownerMe,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

const replace = vi.fn();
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

beforeEach(() => replace.mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof SCOPE>) => ({ ...ownerMe, permissions });
const viewer = meWith({ 'customer.view': SCOPE });
const ID = uid(70);
const PHONE = '+84901234567';
const profile = (over: Record<string, unknown> = {}) => ({
  id: ID,
  mergedFromId: null,
  version: 1,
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
  assignees: [{ userId: uid(5), name: 'Hoa Sale', kind: 'sale' }],
  tags: [{ id: uid(80), name: 'VIP', color: 'rose', archived: false }],
  customFields: { vip_since: '2024-01-15', allergy_flag: true, skin_kind: 'dầu', note_x: 'Bí mật' },
  identities: [
    {
      kind: 'zalo',
      id: uid(90),
      channelAccountId: uid(40),
      channelAccountName: 'Hoa Mai Q1',
      zaloName: 'Thu Ha Zalo',
    },
    { kind: 'phone', id: uid(91), phone: '09xx xxx 567' },
  ],
  conversations: [],
  canEdit: false,
  avatarUrl: null,
  canRevealPhone: false,
  optedOut: false,
  optedOutAt: null,
  optOutSource: null,
  ...over,
});
const def = (n: number, over: Record<string, unknown>) => ({
  id: uid(100 + n),
  key: `k${n}`,
  label: `Trường ${n}`,
  type: 'text',
  options: null,
  sortOrder: n,
  archived: false,
  version: 1,
  ...over,
});
const DEFS = [
  def(3, { key: 'skin_kind', label: 'Loại da', type: 'select', options: ['dầu', 'khô'] }),
  def(1, { key: 'vip_since', label: 'Khách từ', type: 'date' }),
  def(2, { key: 'allergy_flag', label: 'Dễ kích ứng', type: 'boolean' }),
  def(4, { key: 'old_field', label: 'Trường cũ', archived: true }),
  def(5, { key: 'empty_one', label: 'Trường trống' }),
];

interface Options {
  me?: unknown;
  summary?: () => Response;
  notes?: unknown[];
  reveal?: (c: Call) => Response;
  appointments?: () => Response;
}
function setup(options: Options = {}) {
  return mockApi((c) => {
    if (c.path === '/me') return json(options.me ?? viewer);
    if (c.path === `/customers/${ID}`) return options.summary?.() ?? json(profile());
    if (c.path === `/customers/${ID}/timeline`)
      return json({ items: options.notes ?? [], nextCursor: null });
    if (c.path === `/customers/${ID}/appointments`) return options.appointments?.();
    if (c.path === '/customer-fields') return json({ items: DEFS });
    if (c.path === `/customers/${ID}/phone/reveal`)
      return (
        options.reveal?.(c) ??
        json({ customerId: ID, phones: [{ identityId: uid(91), value: PHONE }] })
      );
    return undefined;
  });
}
const render = (client?: QueryClient) => renderScreen(<CustomerProfile id={ID} />, client);

describe('customer profile shell', () => {
  it('follows a retained profile: another id in the answer replaces the route', async () => {
    const kept = uid(71);
    setup({ summary: () => json(profile({ id: kept })) });
    render();
    await waitFor(() => expect(replace).toHaveBeenCalledWith(`/khach-hang/${kept}`));
  });

  it.each([403, 404])('%i shows the same sentence and a way back', async (status) => {
    setup({ summary: () => problem(status, status === 404 ? 'NOT_FOUND' : 'FORBIDDEN') });
    render();
    expect(await screen.findByText('Không tìm thấy hồ sơ trong phạm vi của bạn.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Khách hàng/ }).getAttribute('href')).toBe(
      '/khach-hang',
    );
  });

  it('shows the 403 page and asks for nothing without customer.view', async () => {
    const calls = setup({ me: meWith({ 'chat.view': SCOPE }) });
    render();
    expect(await screen.findByText('Bạn chưa có quyền truy cập')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls.some((c) => c.path.startsWith('/customers'))).toBe(false);
  });

  it('draws seven tabs, mounts one panel, and never calls /clinical or /consents', async () => {
    const calls = setup();
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    const names = screen.getAllByRole('tab').map((tab) => tab.textContent);
    expect(names).toEqual([
      'Tổng quan',
      'Lịch sử',
      'Hội thoại',
      'Liệu trình',
      'Đơn & thu',
      'Hồ sơ da & sức khỏe',
      'Đồng ý',
    ]);
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    await userEvent.click(screen.getByRole('tab', { name: 'Hồ sơ da & sức khỏe' }));
    expect(screen.getAllByRole('tabpanel')).toHaveLength(1);
    // S3-18i replaced the placeholder: this viewer lacks customer.clinical.view.
    expect(await screen.findByText('Bạn không có quyền xem dữ liệu da & sức khỏe.')).toBeTruthy();
    expect(calls.some((c) => /\/clinical|\/consents/.test(c.path))).toBe(false);
  });

  it.each([
    ['billing', 'Đơn & thu'],
    ['packages', 'Liệu trình'],
    ['x', 'Tổng quan'],
    [undefined, 'Tổng quan'],
  ])(
    'initialTab %s selects %s; only the billing and packages tabs read their data',
    async (initialTab, name) => {
      const calls = setup();
      renderScreen(<CustomerProfile id={ID} initialTab={initialTab} />);
      await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
      expect(screen.getByRole('tab', { name }).getAttribute('aria-selected')).toBe('true');
      const reads = () => calls.filter((c) => /\/(billing|orders|payments)$/.test(c.path));
      const packageReads = () => calls.filter((c) => /\/packages$/.test(c.path));
      if (initialTab === 'billing') await waitFor(() => expect(reads()).toHaveLength(3));
      else expect(reads()).toHaveLength(0);
      if (initialTab === 'packages') await waitFor(() => expect(packageReads()).toHaveLength(1));
      else expect(packageReads()).toHaveLength(0);
    },
  );
});

describe('profile header name', () => {
  it('has no customer code in the heading (S35-01: the code is for lists)', async () => {
    setup({ summary: () => json(profile({ customerCode: 'KH4688' })) });
    render();
    expect(await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' })).toBeTruthy();
    expect(screen.queryByRole('heading', { name: /KH4688/ })).toBeNull();
  });
});

describe('profile header avatar', () => {
  const url = 'https://files.example/p1.jpg?sig=1';

  it('shows the signed image in the header', async () => {
    setup({ summary: () => json(profile({ avatarUrl: url })) });
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(document.querySelector('img')?.getAttribute('src')).toBe(url);
  });

  it('shows no image when null, and falls back when the image fails', async () => {
    setup();
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(document.querySelector('img')).toBeNull();
    cleanup();
    setup({ summary: () => json(profile({ avatarUrl: url })) });
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    fireEvent.error(document.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(document.querySelector('img')).toBeNull());
  });
});

describe('phone reveal', () => {
  it('canRevealPhone false: no button', async () => {
    setup();
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(screen.queryByRole('button', { name: 'Xem SĐT đầy đủ' })).toBeNull();
  });

  it('a profile without a phone has no button either', async () => {
    setup({ summary: () => json(profile({ canRevealPhone: true, phone: null })) });
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(screen.queryByRole('button', { name: 'Xem SĐT đầy đủ' })).toBeNull();
  });

  it('one POST, the number shows, "Ẩn số" removes it, and no cache keeps it', async () => {
    const calls = setup({ summary: () => json(profile({ canRevealPhone: true })) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Xem SĐT đầy đủ' }));
    expect(await screen.findByText(PHONE)).toBeTruthy();
    expect(calls.filter((c) => c.path === `/customers/${ID}/phone/reveal`)).toHaveLength(1);
    expect(calls.find((c) => c.path.endsWith('/phone/reveal'))?.method).toBe('POST');
    await userEvent.click(screen.getByRole('button', { name: 'Ẩn số' }));
    expect(screen.queryByText(PHONE)).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Xem SĐT đầy đủ' }));
    await screen.findByText(PHONE);
    view.unmount();
    const kept = [
      ...client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      ...client
        .getMutationCache()
        .getAll()
        .map((m) => m.state.data),
    ];
    expect(JSON.stringify(kept)).not.toContain(PHONE);
  });

  it('a reload that withdraws canRevealPhone hides the number again', async () => {
    let allowed = true;
    setup({ summary: () => json(profile({ canRevealPhone: allowed })) });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(client);
    await userEvent.click(await screen.findByRole('button', { name: 'Xem SĐT đầy đủ' }));
    await screen.findByText(PHONE);
    allowed = false;
    await act(() => client.invalidateQueries({ queryKey: ['inbox', 'customer', ID] }));
    await waitFor(() => expect(screen.queryByText(PHONE)).toBeNull());
  });

  it('a failed reveal toasts a sentence without the number', async () => {
    setup({
      summary: () => json(profile({ canRevealPhone: true })),
      reveal: () => problem(403, 'FORBIDDEN'),
    });
    render();
    await userEvent.click(await screen.findByRole('button', { name: 'Xem SĐT đầy đủ' }));
    expect(await screen.findByText('Không xem được số điện thoại.')).toBeTruthy();
  });
});

describe('overview tab', () => {
  it('renders a profile without a primary branch and opens the consent tab', async () => {
    setup({ summary: () => json(profile()) });
    render();
    expect(await screen.findByRole('tab', { name: /Đồng ý/ })).toBeTruthy();
    expect(screen.queryByText(/Cơ sở chính/)).toBeNull();
    await userEvent.click(screen.getByRole('tab', { name: /Đồng ý/ }));
  });

  it('shows the appointments card and create button with appointment permissions', async () => {
    const calls = setup({
      me: meWith({
        'customer.view': SCOPE,
        'appointment.view': SCOPE,
        'appointment.create': SCOPE,
      }),
      appointments: () => json({ items: [], nextCursor: null }),
    });
    render();
    expect(await screen.findByText('Chưa có lịch hẹn sắp tới.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tạo lịch hẹn' })).toBeTruthy();
    expect(screen.queryByRole('link', { name: 'Xem tất cả' })).toBeNull();
    expect(calls.filter((call) => call.path.endsWith('/appointments'))).toHaveLength(1);
  });

  it('does not fetch appointments for the existing customer-only viewer', async () => {
    const calls = setup();
    render();
    await screen.findByRole('heading', { name: 'Nguyễn Thu Hà' });
    expect(screen.queryByText('Lịch hẹn sắp tới')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tạo lịch hẹn' })).toBeNull();
    expect(calls.some((call) => call.path.endsWith('/appointments'))).toBe(false);
  });
  const note = {
    kind: 'customer_note',
    id: 'n1',
    at: '2026-11-01T02:00:00.000Z',
    author: { id: uid(4), name: 'Quản Lý' },
    body: 'Thích <b>sáng</b>',
  };

  it('shows custom fields by definition, skipping archived ones', async () => {
    setup();
    render();
    expect(await screen.findByText('Loại da')).toBeTruthy();
    expect(screen.getByText('dầu')).toBeTruthy();
    expect(screen.getByText('15/01/2024')).toBeTruthy();
    expect(screen.getByText('Dễ kích ứng').nextElementSibling?.textContent).toBe('Có');
    expect(screen.getByText('Trường trống').nextElementSibling?.textContent).toBe('—');
    expect(screen.queryByText('Trường cũ')).toBeNull();
    expect(screen.queryByText('Bí mật')).toBeNull();
    expect(screen.getByText('07/05/1990')).toBeTruthy();
    expect(screen.getByText('Nữ')).toBeTruthy();
  });

  it('shows customer notes as plain text and the Zalo identity with its account', async () => {
    setup({ notes: [note] });
    render();
    expect(await screen.findByText('Thích <b>sáng</b>')).toBeTruthy();
    expect(screen.getByText(/Zalo · Hoa Mai Q1/)).toBeTruthy();
    expect(screen.getByText('Thu Ha Zalo')).toBeTruthy();
    expect(screen.getByText('Hoa Sale')).toBeTruthy();
    expect(screen.getByText('Zalo ID luôn đi kèm tài khoản Zalo của từng cơ sở.')).toBeTruthy();
  });

  it('says so when there is no note', async () => {
    setup();
    render();
    expect(await screen.findByText('Chưa có ghi chú.')).toBeTruthy();
  });
});
