// @vitest-environment jsdom
// S3-17j: Settings -> quick replies (US-INB-13). Display rules only; the API checks every call.
import { cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/cai-dat/tin-mau/page';
import { scopeOptions, quickReplyErrorKey } from '../lib/settings/quick-replies';
import { ApiError } from '../lib/api/client';
import {
  json,
  managerMe,
  mockApi,
  ownerMe,
  polyfillDialog,
  problem,
  renderScreen,
  uid,
  type Call,
} from './helpers/api-harness';

vi.mock('@/lib/realtime/realtime-provider', () => ({
  useRealtimeSync: () => undefined,
  useRealtimeEvent: () => undefined,
}));
beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const owner = {
  ...ownerMe,
  permissions: { ...ownerMe.permissions, 'chat.assign': ALL },
};
const manager = {
  ...managerMe,
  permissions: {
    'chat.assign': { all: false, branchIds: [uid(2)], assigned: false, own: false },
  },
};
const reply = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(60 + n),
  branchId: null,
  title: `Mẫu ${n}`,
  body: `Chào {ten_khach} ${n}`,
  version: 1,
  updatedAt: '2026-11-10T02:00:00.000Z',
  canEdit: true,
  ...over,
});

function routes(me: unknown, items: unknown[], extra?: (c: Call) => Response | undefined) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/tenant') return json({ name: 'Spa Hoa Mai' });
    if (c.path === '/quick-replies' && c.method === 'GET') return json({ items });
    return extra?.(c);
  };
}

describe('scopeOptions', () => {
  it('gives the owner the whole spa and every branch', () => {
    expect(scopeOptions(owner as never)).toEqual([
      { branchId: null, name: null },
      { branchId: uid(2), name: 'Cơ sở Q1' },
      { branchId: uid(3), name: 'Cơ sở Q3' },
    ]);
  });
  it('gives a branch manager only their branch', () => {
    expect(scopeOptions({ ...manager, branches: [...ownerMe.branches] } as never)).toEqual([
      { branchId: uid(2), name: 'Cơ sở Q1' },
    ]);
  });
  it('gives nothing without chat.assign', () => {
    expect(scopeOptions({ ...manager, permissions: {} } as never)).toEqual([]);
  });
});

describe('quickReplyErrorKey', () => {
  const err = (status: number, code: string) =>
    ApiError.fromResponse(problem(status, code), {
      type: 'about:blank',
      title: 'x',
      status,
      code,
      instance: '/',
      requestId: 'r',
    });
  it.each([
    [409, 'VERSION_CONFLICT', 'conflict'],
    [409, 'QUICK_REPLY_TITLE_TAKEN', 'titleTaken'],
    [409, 'QUICK_REPLY_LIMIT_REACHED', 'limit'],
    [404, 'NOT_FOUND', 'gone'],
    [403, 'PERMISSION_DENIED', 'forbidden'],
    [400, 'BAD_REQUEST', 'invalid'],
    [500, 'INTERNAL_ERROR', 'generic'],
  ])('maps %i %s to %s', (status, code, key) => {
    expect(quickReplyErrorKey(err(status, code))).toBe(key);
  });
  it('maps a non-API error to generic', () => {
    expect(quickReplyErrorKey(new Error('boom'))).toBe('generic');
  });
});

describe('quick replies page', () => {
  it('shows the forbidden page and never loads the list without chat.assign', async () => {
    const calls = mockApi(routes({ ...managerMe, permissions: { 'chat.view': ALL } }, []));
    renderScreen(<Page />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/quick-replies')).toBe(false);
  });

  it('groups by scope and shows script text verbatim with its variables', async () => {
    mockApi(
      routes(owner, [
        reply(1, { body: '<script>alert(1)</script> {ten_khach} {gio_hen}' }),
        reply(2, { branchId: uid(2) }),
      ]),
    );
    renderScreen(<Page />);
    expect(await screen.findByText('<script>alert(1)</script> {ten_khach} {gio_hen}')).toBeTruthy();
    expect(document.querySelector('script')).toBeNull();
    expect(screen.getByRole('heading', { name: 'Toàn spa' })).toBeTruthy();
    expect(screen.getByRole('heading', { name: 'Cơ sở Q1' })).toBeTruthy();
  });

  it('shows the empty state', async () => {
    mockApi(routes(owner, []));
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có tin mẫu.')).toBeTruthy();
  });

  it('adds a whole-spa reply with POST { branchId: null, title, body }', async () => {
    const calls = mockApi(
      routes(owner, [], (c) =>
        c.path === '/quick-replies' && c.method === 'POST' ? json(reply(9), 201) : undefined,
      ),
    );
    renderScreen(<Page />);
    const form = await screen.findByRole('form', { name: 'Thêm tin mẫu' });
    const user = userEvent.setup();
    await user.type(within(form).getByLabelText('Tiêu đề'), 'Chào mừng');
    await user.type(within(form).getByLabelText('Nội dung'), 'Xin chào');
    await user.click(within(form).getByRole('button', { name: 'Lưu tin mẫu' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'POST')).toBeTruthy());
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      branchId: null,
      title: 'Chào mừng',
      body: 'Xin chào',
    });
  });

  it('offers a branch manager only their branch and hides the whole-spa choice', async () => {
    mockApi(routes({ ...manager, branches: [...ownerMe.branches] }, []));
    renderScreen(<Page />);
    const select = await screen.findByLabelText('Phạm vi');
    const names = within(select)
      .getAllByRole('option')
      .map((o) => o.textContent);
    expect(names).toEqual(['Cơ sở Q1']);
  });

  it('explains and hides the form when no scope is available', async () => {
    mockApi(routes({ ...manager, branches: [] }, []));
    renderScreen(<Page />);
    expect(await screen.findByText('Bạn không có quyền sửa tin nhắn mẫu toàn spa')).toBeTruthy();
    expect(screen.queryByRole('form', { name: 'Thêm tin mẫu' })).toBeNull();
  });

  it('edits in place with the version', async () => {
    const calls = mockApi(
      routes(owner, [reply(1, { version: 3 })], (c) =>
        c.method === 'PATCH' ? json(reply(1, { version: 4, title: 'Mới' })) : undefined,
      ),
    );
    renderScreen(<Page />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sửa Mẫu 1' }));
    const item = screen.getByRole('listitem');
    const title = within(item).getByLabelText('Tiêu đề');
    await user.clear(title);
    await user.type(title, 'Mới');
    await user.click(within(item).getByRole('button', { name: 'Lưu tin mẫu' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'PATCH')).toBeTruthy());
    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.path).toBe(`/quick-replies/${uid(61)}`);
    expect(patch?.body).toEqual({ version: 3, title: 'Mới' });
  });

  it('shows the placeholder hint literally', async () => {
    mockApi(routes(owner, [reply(1)]));
    renderScreen(<Page />);
    expect(await screen.findByText('Biến: {ten_khach}, {gio_hen}')).toBeTruthy();
  });

  it('discards an abandoned draft when editing is cancelled', async () => {
    mockApi(routes(owner, [reply(1)]));
    renderScreen(<Page />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sửa Mẫu 1' }));
    const item = screen.getByRole('listitem');
    fireEvent.change(within(item).getByLabelText('Tiêu đề'), { target: { value: 'Bỏ dở' } });
    await user.click(within(item).getByRole('button', { name: 'Hủy' }));
    await user.click(screen.getByRole('button', { name: 'Sửa Mẫu 1' }));
    expect(
      (within(screen.getByRole('listitem')).getByLabelText('Tiêu đề') as HTMLInputElement).value,
    ).toBe('Mẫu 1');
  });

  it('says so and reloads on a version conflict', async () => {
    const calls = mockApi(
      routes(owner, [reply(1)], (c) =>
        c.method === 'PATCH' ? problem(409, 'VERSION_CONFLICT') : undefined,
      ),
    );
    renderScreen(<Page />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Sửa Mẫu 1' }));
    const item = screen.getByRole('listitem');
    fireEvent.change(within(item).getByLabelText('Nội dung'), { target: { value: 'Khác' } });
    await user.click(within(item).getByRole('button', { name: 'Lưu tin mẫu' }));
    expect(await screen.findByText('Tin mẫu vừa được người khác sửa.')).toBeTruthy();
    const before = calls.filter((c) => c.path === '/quick-replies' && c.method === 'GET').length;
    await user.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() =>
      expect(calls.filter((c) => c.path === '/quick-replies' && c.method === 'GET').length).toBe(
        before + 1,
      ),
    );
  });

  it.each([
    ['QUICK_REPLY_TITLE_TAKEN', 'Đã có tin mẫu cùng tiêu đề ở phạm vi này.'],
    ['QUICK_REPLY_LIMIT_REACHED', 'Đã đạt số tin mẫu tối đa.'],
  ])('shows its own sentence for %s on create', async (code, sentence) => {
    mockApi(
      routes(owner, [], (c) =>
        c.path === '/quick-replies' && c.method === 'POST' ? problem(409, code) : undefined,
      ),
    );
    renderScreen(<Page />);
    const form = await screen.findByRole('form', { name: 'Thêm tin mẫu' });
    fireEvent.change(within(form).getByLabelText('Tiêu đề'), { target: { value: 'A' } });
    fireEvent.change(within(form).getByLabelText('Nội dung'), { target: { value: 'B' } });
    await userEvent.setup().click(within(form).getByRole('button', { name: 'Lưu tin mẫu' }));
    expect(await within(form).findByText(sentence)).toBeTruthy();
  });

  it('hides edit and delete when the server says canEdit is false', async () => {
    mockApi(routes(owner, [reply(1, { canEdit: false }), reply(2)]));
    renderScreen(<Page />);
    await screen.findByText('Mẫu 1');
    expect(screen.queryByRole('button', { name: 'Sửa Mẫu 1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Xóa Mẫu 1' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Sửa Mẫu 2' })).toBeTruthy();
  });

  it('confirms before DELETE', async () => {
    const calls = mockApi(routes(owner, [reply(1)]));
    renderScreen(<Page />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole('button', { name: 'Xóa Mẫu 1' }));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
    const dialog = await screen.findByRole('dialog');
    await user.click(within(dialog).getByRole('button', { name: 'Xóa' }));
    await waitFor(() => expect(calls.find((c) => c.method === 'DELETE')).toBeTruthy());
    expect(calls.find((c) => c.method === 'DELETE')?.path).toBe(`/quick-replies/${uid(61)}`);
  });
});
