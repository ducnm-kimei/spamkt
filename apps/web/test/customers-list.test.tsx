// @vitest-environment jsdom
// S3-18a; US-CUS-01, US-CUS-04; brainstorm §3.2; invariants 2, 7: the customer list page. The API
// is a scripted fetch; the page shows the masked phone verbatim and never offers a reveal here.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/khach-hang/page';
import { json, mockApi, ownerMe, renderScreen, uid, type Call } from './helpers/api-harness';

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

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const SCOPE = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof SCOPE>) => ({ ...ownerMe, permissions });
const viewer = meWith({ 'customer.view': SCOPE });
const manager = meWith({ 'customer.view': SCOPE, 'user.manage': SCOPE });

const TAG = uid(50);
const STAFF = uid(51);
const item = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(60 + n),
  name: `Khách ${n}`,
  avatarName: `Khách ${n}`,
  phone: '09xx xxx 123',
  tags: [{ id: TAG, name: 'VIP', color: 'rose' }],
  source: 'zalo',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-10-01T00:00:00.000Z',
  avatarUrl: null,
  saleAssignees: [{ userId: STAFF, name: 'Hoa Sale' }],
  ...over,
});

function setup(
  me: unknown,
  list: (call: Call) => unknown = () => ({ items: [item(1)], nextCursor: null }),
) {
  return mockApi((call) => {
    if (call.path === '/me') return json(me);
    if (call.path === '/customer-tags')
      return json({ items: [{ id: TAG, name: 'VIP', color: 'rose', archived: false }] });
    if (call.path === '/users')
      return json({ items: [{ id: STAFF, fullName: 'Hoa Sale' }], nextCursor: null });
    if (call.path === '/customers') return json(list(call));
    return undefined;
  });
}
const listCalls = (calls: Call[]) => calls.filter((call) => call.path === '/customers');

describe('customer list page', () => {
  beforeEach(() => vi.stubGlobal('scrollTo', vi.fn()));

  it('shows the 403 page and never asks for customers without customer.view', async () => {
    const calls = setup(meWith({ 'chat.view': SCOPE }));
    renderScreen(<Page />);
    expect(await screen.findByText('Bạn chưa có quyền truy cập')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(listCalls(calls)).toEqual([]);
  });

  it('asks for the first page of 30 and shows the heading', async () => {
    const calls = setup(viewer);
    renderScreen(<Page />);
    expect(await screen.findByText('Khách 1')).toBeTruthy();
    expect(screen.getByRole('heading', { level: 1, name: 'Khách hàng' })).toBeTruthy();
    expect(screen.getByText('MỖI KHÁCH HÀNG LÀ MỘT CÂU CHUYỆN')).toBeTruthy();
    expect(listCalls(calls)[0]?.search).toBe('?limit=30');
  });

  it('shows the signed avatar image, and the person icon (no digit initials) without one', async () => {
    const url = 'https://files.example/c1.jpg?sig=1';
    setup(viewer, () => ({
      items: [
        item(1, { avatarUrl: url }),
        item(2, { name: '090 123 456', avatarName: '090 123 456' }),
      ],
      nextCursor: null,
    }));
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    const imgs = Array.from(document.querySelectorAll('img'));
    expect(imgs).toHaveLength(1);
    expect(imgs[0]?.getAttribute('src')).toBe(url);
    expect(screen.getByText('090 123 456')).toBeTruthy();
    expect(screen.queryByText('09')).toBeNull();
  });

  it('shows the list label and takes the initials from avatarName (S35-01)', async () => {
    setup(viewer, () => ({
      items: [item(1, { name: 'KH4688 - Lan Anh', avatarName: 'Lan Anh' })],
      nextCursor: null,
    }));
    renderScreen(<Page />);
    expect(await screen.findByText('KH4688 - Lan Anh')).toBeTruthy();
    expect(screen.getByText('LA')).toBeTruthy();
    expect(document.querySelector('.lucide-user-round')).toBeNull();
  });

  it('shows the person icon for a code without a name (S35-01)', async () => {
    setup(viewer, () => ({
      items: [item(1, { name: 'KH9', avatarName: null })],
      nextCursor: null,
    }));
    renderScreen(<Page />);
    const label = await screen.findByText('KH9');
    expect(label.parentElement?.querySelector('.lucide-user-round')).toBeTruthy();
  });

  it('falls back when the image fails to load', async () => {
    setup(viewer, () => ({
      items: [item(1, { avatarUrl: 'https://files.example/c1.jpg?sig=1' })],
      nextCursor: null,
    }));
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    fireEvent.error(document.querySelector('img') as HTMLImageElement);
    await waitFor(() => expect(document.querySelector('img')).toBeNull());
  });

  it('shows the masked phone verbatim and offers no reveal here', async () => {
    const calls = setup(viewer);
    renderScreen(<Page />);
    expect((await screen.findAllByText('09xx xxx 123')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Xem SĐT đầy đủ/ })).toBeNull();
    expect(calls.some((call) => call.path.includes('/phone/reveal'))).toBe(false);
  });

  it('renders a customer without a primary branch (ADR 0003 M19)', async () => {
    setup(viewer, () => ({
      items: [item(3)],
      nextCursor: null,
    }));
    renderScreen(<Page />);
    expect(await screen.findAllByText('Khách 3')).not.toHaveLength(0);
    expect(screen.queryByText('Cơ sở Q1')).toBeNull();
  });

  it('shows a dash for no phone, a fallback name, and "Chưa có" for no sale', async () => {
    setup(viewer, () => ({
      items: [item(2, { name: null, avatarName: null, phone: null, saleAssignees: [], tags: [] })],
      nextCursor: null,
    }));
    renderScreen(<Page />);
    expect(await screen.findAllByText('Khách chưa có tên')).not.toHaveLength(0);
    expect(screen.getAllByText('—').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Chưa có').length).toBeGreaterThan(0);
  });

  it('prints a customer name with markup as plain text', async () => {
    setup(viewer, () => ({
      items: [item(3, { name: '<script>alert(1)</script>' })],
      nextCursor: null,
    }));
    const { container } = renderScreen(<Page />);
    expect((await screen.findAllByText('<script>alert(1)</script>')).length).toBeGreaterThan(0);
    expect(container.querySelector('script')).toBeNull();
  });

  it('links each profile to /khach-hang/<id>', async () => {
    setup(viewer);
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    const links = screen.getAllByRole('link', { name: /Xem hồ sơ/ });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link.getAttribute('href')).toBe(`/khach-hang/${uid(61)}`);
  });

  it('searches after the debounce with q, and not for one character', async () => {
    const calls = setup(viewer);
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    const box = screen.getByRole('searchbox');
    await userEvent.type(box, 'a');
    await new Promise((resolve) => setTimeout(resolve, 450));
    expect(listCalls(calls).every((call) => !call.search.includes('q='))).toBe(true);
    await userEvent.type(box, 'n');
    await waitFor(() => expect(listCalls(calls).some((c) => c.search.includes('q=an'))).toBe(true));
  });

  it('filters by tag, source, tier and stage with the API names', async () => {
    const calls = setup(viewer);
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    await within(screen.getByLabelText('Nhãn')).findByRole('option', { name: 'VIP' });
    await userEvent.selectOptions(screen.getByLabelText('Nhãn'), TAG);
    await waitFor(() => expect(listCalls(calls).at(-1)?.search).toContain(`tagId=${TAG}`));
    await userEvent.selectOptions(screen.getByLabelText('Nguồn'), 'zalo');
    await waitFor(() => expect(listCalls(calls).at(-1)?.search).toContain('source=zalo'));
    await userEvent.selectOptions(screen.getByLabelText('Hạng'), 'vip');
    await waitFor(() => expect(listCalls(calls).at(-1)?.search).toContain('tier=vip'));
    await userEvent.selectOptions(screen.getByLabelText('Giai đoạn'), 'dormant');
    await waitFor(() => expect(listCalls(calls).at(-1)?.search).toContain('stage=dormant'));
  });

  it('shows the assignee filter only with user.manage, and asks /users only then', async () => {
    const plain = setup(viewer);
    const first = renderScreen(<Page />);
    await screen.findByText('Khách 1');
    expect(screen.queryByLabelText('Phụ trách')).toBeNull();
    expect(plain.some((call) => call.path === '/users')).toBe(false);
    first.unmount();
    vi.unstubAllGlobals();
    const calls = setup(manager);
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    await screen.findByRole('option', { name: 'Hoa Sale' });
    await userEvent.selectOptions(screen.getByLabelText('Phụ trách'), STAFF);
    await waitFor(() =>
      expect(listCalls(calls).at(-1)?.search).toContain(`assigneeUserId=${STAFF}`),
    );
  });

  it('loads the next page with the cursor', async () => {
    const calls = setup(viewer, (call) =>
      call.search.includes('cursor=c1')
        ? { items: [item(5)], nextCursor: null }
        : { items: [item(1)], nextCursor: 'c1' },
    );
    renderScreen(<Page />);
    await screen.findByText('Khách 1');
    await userEvent.click(screen.getByRole('button', { name: 'Tải thêm' }));
    expect(await screen.findByText('Khách 5')).toBeTruthy();
    expect(listCalls(calls).at(-1)?.search).toContain('cursor=c1');
    expect(screen.queryByRole('button', { name: 'Tải thêm' })).toBeNull();
  });

  it('says so when nothing is in scope, and when filters match nothing', async () => {
    setup(viewer, () => ({ items: [], nextCursor: null }));
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có khách nào trong phạm vi của bạn.')).toBeTruthy();
    await within(screen.getByLabelText('Nhãn')).findByRole('option', { name: 'VIP' });
    await userEvent.selectOptions(screen.getByLabelText('Hạng'), 'vip');
    expect(
      await screen.findByText('Không có kết quả phù hợp. Hãy thử thay đổi bộ lọc.'),
    ).toBeTruthy();
  });

  it('shows an error with a retry that asks again', async () => {
    let fail = true;
    const calls = setup(viewer, () => {
      if (fail) throw new Error('x');
      return { items: [item(1)], nextCursor: null };
    });
    // A thrown route handler becomes a rejected fetch: the query errors.
    renderScreen(<Page />);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('Không tải được.');
    const before = listCalls(calls).length;
    fail = false;
    await userEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    await screen.findByText('Khách 1');
    expect(listCalls(calls).length).toBeGreaterThan(before);
  });
});
