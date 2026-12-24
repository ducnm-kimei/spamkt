// @vitest-environment jsdom
// S6-13b: segment editor. Client checks only help; the server still answers 400/404/409.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SegmentEditor } from '../components/campaign/segment-editor';
import type { Me } from '../lib/auth/use-me';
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

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'campaign.create': ALL, 'customer.view': ALL },
} as unknown as Me;
const manager = {
  ...managerMe,
  permissions: {
    ...managerMe.permissions,
    'campaign.create': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
} as unknown as Me;

const replace = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace }),
  usePathname: () => '/campaign/segment',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));
vi.mock('@/lib/realtime/realtime-provider', async (original) => ({
  ...(await original<object>()),
  useRealtimeSync: () => undefined,
}));
beforeEach(() => replace.mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const SEGMENT = uid(50);
const stored = {
  id: SEGMENT,
  name: 'Khách VIP',
  branchId: uid(2),
  status: 'active',
  version: 3,
  filter: { tiers: ['vip'] },
  filterVersion: 1,
  createdAt: '2026-11-20T03:00:00.000Z',
  updatedAt: '2026-11-21T03:00:00.000Z',
};
const CUSTOMER = {
  id: uid(70),
  name: 'Lan',
  phone: '09xx xxx 123',
  tags: [],
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-11-20T03:00:00.000Z',
  avatarUrl: null,
  saleAssignees: [],
};

function setup(
  me: Me,
  write: (call: Call) => Response = () => json(stored),
  detail: () => Response = () => json(stored),
) {
  return mockApi((c) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/customer-tags') {
      return json({ items: [{ id: uid(60), name: 'Khách quen', color: 'rose', archived: false }] });
    }
    if (c.path === '/customers' && c.method === 'GET') {
      return json({ items: [CUSTOMER], nextCursor: null });
    }
    if (c.path === '/customers/lookup' && c.method === 'POST') {
      return json({ items: [{ id: CUSTOMER.id, name: CUSTOMER.name, phone: CUSTOMER.phone }] });
    }
    if (c.path === `/segments/${SEGMENT}` && c.method === 'GET') return detail();
    if (c.method === 'POST' || c.method === 'PATCH') return write(c);
    return undefined;
  });
}
const writes = (calls: Call[]) => calls.filter((c) => c.method === 'POST' || c.method === 'PATCH');
const nameField = () => screen.findByLabelText('Tên segment');
const save = () => userEvent.click(screen.getByRole('button', { name: 'Lưu' }));

describe('segment editor', () => {
  it('creates a tenant-wide segment for the owner', async () => {
    const calls = setup(owner);
    renderScreen(<SegmentEditor me={owner} id="moi" />);
    await userEvent.type(await nameField(), 'VIP Q1');
    await userEvent.click(screen.getByRole('checkbox', { name: 'VIP' }));
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/campaign/segment'));
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]).toMatchObject({ method: 'POST', path: '/segments' });
    expect(writes(calls)[0]?.body).toEqual({
      name: 'VIP Q1',
      branchId: null,
      filterVersion: 1,
      filter: { tiers: ['vip'] },
    });
    const anyTags = await screen.findByRole('group', { name: 'Có nhãn (bất kỳ)' });
    expect(within(anyTags).getByRole('checkbox', { name: 'Khách quen' })).toBeTruthy();
    const noTags = screen.getByRole('group', { name: 'Không có nhãn' });
    expect(within(noTags).getByRole('checkbox', { name: 'Khách quen' })).toBeTruthy();
  });

  it('limits a branch manager to their branch and hides tags', async () => {
    const calls = setup(manager);
    renderScreen(<SegmentEditor me={manager} id="moi" />);
    await userEvent.type(await nameField(), 'Q1');
    const scope = screen.getByLabelText('Phạm vi');
    expect(screen.queryByRole('option', { name: 'Toàn spa' })).toBeNull();
    expect((scope as HTMLSelectElement).value).toBe(uid(2));
    expect(screen.queryByRole('group', { name: 'Có nhãn (bất kỳ)' })).toBeNull();
    expect(screen.queryByRole('group', { name: 'Không có nhãn' })).toBeNull();
    await save();
    await waitFor(() => expect(writes(calls)).toHaveLength(1));
    expect(writes(calls)[0]?.body).toMatchObject({ branchId: uid(2), filter: {} });
    expect(calls.some((c) => c.path === '/customer-tags')).toBe(false);
  });

  it('renames with the smallest PATCH', async () => {
    const calls = setup(owner);
    renderScreen(<SegmentEditor me={owner} id={SEGMENT} />);
    const name = await nameField();
    expect(screen.getByText('Cơ sở Q1')).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'VIP' }) as HTMLInputElement).checked).toBe(true);
    await userEvent.clear(name);
    await userEvent.type(name, 'Mới');
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/campaign/segment'));
    expect(writes(calls)).toHaveLength(1);
    expect(writes(calls)[0]).toMatchObject({ method: 'PATCH', path: `/segments/${SEGMENT}` });
    expect(writes(calls)[0]?.body).toEqual({ version: 3, name: 'Mới' });
  });

  it('shows the name-taken sentence on create', async () => {
    setup(owner, () => problem(409, 'SEGMENT_NAME_TAKEN'));
    renderScreen(<SegmentEditor me={owner} id="moi" />);
    await userEvent.type(await nameField(), 'VIP');
    await save();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Đã có segment đang dùng với tên này.',
    );
    expect(replace).not.toHaveBeenCalled();
  });

  it('shows the in-use sentence on edit', async () => {
    setup(owner, () => problem(409, 'SEGMENT_IN_USE'));
    renderScreen(<SegmentEditor me={owner} id={SEGMENT} />);
    await userEvent.click(await screen.findByRole('checkbox', { name: 'Mới' }));
    await save();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Segment đang được campaign sử dụng.',
    );
  });

  it('blocks a reversed created range without sending', async () => {
    const calls = setup(owner);
    renderScreen(<SegmentEditor me={owner} id="moi" />);
    await userEvent.type(await nameField(), 'VIP');
    const [from] = screen.getAllByLabelText('Từ ngày');
    const [to] = screen.getAllByLabelText('Đến ngày');
    fireEvent.change(from as HTMLElement, { target: { value: '2026-12-02' } });
    fireEvent.change(to as HTMLElement, { target: { value: '2026-12-01' } });
    await save();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Ngày tạo hồ sơ: ngày kết thúc phải sau ngày bắt đầu.',
    );
    expect(writes(calls)).toHaveLength(0);
  });

  it('says not found on a 404', async () => {
    setup(owner, undefined, () => problem(404, 'NOT_FOUND'));
    renderScreen(<SegmentEditor me={owner} id={SEGMENT} />);
    expect(await screen.findByText('Không tìm thấy hoặc bạn không có quyền xem.')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Hủy' }).getAttribute('href')).toBe(
      '/campaign/segment',
    );
  });

  it('works from the keyboard', async () => {
    setup(owner);
    renderScreen(<SegmentEditor me={owner} id="moi" />);
    const name = await nameField();
    expect(document.activeElement).toBe(name);
    const vip = screen.getByRole('checkbox', { name: 'VIP' });
    for (let i = 0; i < 10 && document.activeElement !== vip; i += 1) await userEvent.tab();
    expect(document.activeElement).toBe(vip);
    await userEvent.keyboard(' ');
    expect((vip as HTMLInputElement).checked).toBe(true);
  });

  it('shows the preview button to a user who can view Zalo channels', async () => {
    const viewer = {
      ...owner,
      permissions: { ...owner.permissions, 'channel.view': ALL },
    } as unknown as Me;
    const calls = mockApi((c) => {
      if (c.path === '/me') return json(viewer);
      if (c.path === '/customer-tags') return json({ items: [] });
      if (c.path === '/channel-accounts/health') {
        return json({
          items: [
            {
              id: uid(10),
              branchId: uid(2),
              branchName: 'Cơ sở Q1',
              displayName: null,
              sessionState: 'connected',
            },
          ],
          nextCursor: null,
          asOf: '2026-11-20T03:00:00.000Z',
        });
      }
      return undefined;
    });
    renderScreen(<SegmentEditor me={viewer} id="moi" />);
    expect(await screen.findByRole('button', { name: 'Xem số khách' })).toBeTruthy();
    expect(screen.getByText('Số khách xem trước')).toBeTruthy();
    expect(writes(calls)).toHaveLength(0);
  });

  it('creates a v2 segment with only included customers when there are no conditions', async () => {
    const calls = setup(owner);
    renderScreen(<SegmentEditor me={owner} id="moi" />);
    await userEvent.type(await nameField(), 'VIP chỉ định');
    const search = screen.getByLabelText('Tìm khách cho Khách chỉ định (tên hoặc SĐT)');
    await userEvent.type(search, 'Lan');
    await userEvent.click(await screen.findByRole('button', { name: /Lan · 09xx xxx 123/ }));
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/campaign/segment'));
    const post = writes(calls).find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      name: 'VIP chỉ định',
      branchId: null,
      filterVersion: 2,
      filter: { includeCustomerIds: [uid(70)], onlyIncluded: true },
    });
  });

  it('keeps conditions with included customers and drops onlyIncluded', async () => {
    const calls = setup(owner);
    renderScreen(<SegmentEditor me={owner} id="moi" />);
    await userEvent.type(await nameField(), 'VIP');
    await userEvent.click(screen.getByRole('checkbox', { name: 'VIP' }));
    await userEvent.type(
      screen.getByLabelText('Tìm khách cho Khách chỉ định (tên hoặc SĐT)'),
      'Lan',
    );
    await userEvent.click(await screen.findByRole('button', { name: /Lan · 09xx xxx 123/ }));
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/campaign/segment'));
    const post = writes(calls).find((c) => c.method === 'POST');
    expect(post?.body).toEqual({
      name: 'VIP',
      branchId: null,
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [uid(70)] },
    });
    expect(post?.body.filter).not.toHaveProperty('onlyIncluded');
  });

  it('hides the picker without customer.view and renames a v2 segment without filter', async () => {
    const v2 = {
      ...stored,
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [uid(70)] },
    };
    const calls = setup(manager, undefined, () => json(v2));
    renderScreen(<SegmentEditor me={manager} id={SEGMENT} />);
    const name = await nameField();
    expect(screen.queryByLabelText(/Tìm khách cho/)).toBeNull();
    expect(screen.getByText('Cần quyền xem khách hàng để chọn khách.')).toBeTruthy();
    expect(screen.getByText('1 khách chỉ định · 0 loại trừ')).toBeTruthy();
    await userEvent.clear(name);
    await userEvent.type(name, 'Mới');
    await save();
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/campaign/segment'));
    const patch = writes(calls).find((c) => c.method === 'PATCH');
    expect(patch?.body).toEqual({ version: 3, name: 'Mới' });
    expect(patch?.body).not.toHaveProperty('filter');
    expect(calls.some((c) => c.path === '/customers' || c.path === '/customers/lookup')).toBe(
      false,
    );
  });

  it('loads and previews a v2 segment and shows a 404 on save', async () => {
    const v2 = {
      ...stored,
      filterVersion: 2,
      filter: { tiers: ['vip'], includeCustomerIds: [uid(70)] },
    };
    const viewer = {
      ...owner,
      permissions: { ...owner.permissions, 'channel.view': ALL },
    } as unknown as Me;
    const calls = mockApi((c) => {
      if (c.path === '/me') return json(viewer);
      if (c.path === '/customer-tags') return json({ items: [] });
      if (c.path === '/customers/lookup' && c.method === 'POST') {
        return json({ items: [{ id: uid(70), name: 'Lan', phone: '09xx xxx 123' }] });
      }
      if (c.path === '/channel-accounts/health') {
        return json({
          items: [
            {
              id: uid(10),
              branchId: uid(2),
              branchName: 'Cơ sở Q1',
              displayName: null,
              sessionState: 'connected',
            },
          ],
          nextCursor: null,
          asOf: '2026-11-20T03:00:00.000Z',
        });
      }
      if (c.path === `/segments/${SEGMENT}` && c.method === 'GET') return json(v2);
      if (c.path === '/segments/preview' && c.method === 'POST') {
        return json({
          total: 1,
          afterExclusions: 1,
          exclusions: [],
          notEvaluated: [],
          sample: null,
        });
      }
      if (c.method === 'PATCH') return problem(404, 'NOT_FOUND');
      return undefined;
    });
    renderScreen(<SegmentEditor me={viewer} id={SEGMENT} />);
    const name = await nameField();
    expect(screen.queryByText('Bộ lọc này tạo bằng phiên bản khác, chỉ sửa được tên.')).toBeNull();
    await userEvent.click(await screen.findByRole('button', { name: 'Xem số khách' }));
    await waitFor(() => {
      const previews = calls.filter((c) => c.path === '/segments/preview');
      expect(previews).toHaveLength(1);
      expect(previews[0]?.body).toMatchObject({
        filterVersion: 2,
        filter: { tiers: ['vip'], includeCustomerIds: [uid(70)] },
      });
    });
    await userEvent.clear(name);
    await userEvent.type(name, 'Mới');
    await save();
    expect((await screen.findByRole('alert')).textContent).toBe(
      'Không tìm thấy hoặc bạn không có quyền xem.',
    );
  });
});
