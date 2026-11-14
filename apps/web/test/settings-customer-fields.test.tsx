// @vitest-environment jsdom
// S3-18l: Settings -> customer data -> custom fields (US-CUS-03, brainstorm §3.16). Display rules
// only; the API checks tenant.settings on every call (invariants 2, 3).
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/cai-dat/du-lieu-khach/page';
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
const def = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(80 + n),
  key: `truong_${n}`,
  label: `Trường ${n}`,
  type: 'text',
  options: null,
  sortOrder: n,
  archived: false,
  version: 3,
  ...over,
});

function routes(
  items: unknown[],
  extra?: (c: Call) => Response | undefined,
  me: unknown = { ...ownerMe, permissions: { ...ownerMe.permissions, 'customer.view': ALL } },
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/tenant')
      return json({ name: 'Spa Hoa Mai', settings: { consentTextVersion: null } });
    if (c.path === '/customer-tags' && c.method === 'GET') return json({ items: [] });
    if (c.path === '/customer-fields' && c.method === 'GET') return json({ items });
    return extra?.(c);
  };
}

describe('customer data settings page', () => {
  it('shows the forbidden page and never loads the definitions without tenant.settings', async () => {
    const calls = mockApi(
      routes([], undefined, { ...managerMe, permissions: { 'chat.view': ALL } }),
    );
    renderScreen(<Page />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/customer-fields')).toBe(false);
  });

  it.each([
    ['tenant.settings', { 'tenant.settings': ALL }],
    ['customer.view', { 'customer.view': ALL }],
  ])('shows the forbidden page with only %s and calls no API', async (_held, permissions) => {
    const calls = mockApi(routes([], undefined, { ...managerMe, permissions }));
    renderScreen(<Page />);
    expect(await screen.findByRole('heading', { name: 'Bạn chưa có quyền truy cập' })).toBeTruthy();
    expect(calls.some((c) => c.path === '/customer-fields')).toBe(false);
  });

  it('lists the definitions with type, options and archived state inside the settings frame', async () => {
    mockApi(
      routes([
        def(1),
        def(2, { type: 'select', options: ['Da dầu', 'Da khô'] }),
        def(3, { type: 'boolean', archived: true, label: '<script>alert(1)</script>' }),
      ]),
    );
    renderScreen(<Page />);
    expect(
      await screen.findByRole('heading', { name: 'Trường tùy chỉnh khách hàng' }),
    ).toBeTruthy();
    expect(screen.getByRole('navigation', { name: 'Mục cài đặt' })).toBeTruthy();
    expect(await screen.findByText('3/30 trường')).toBeTruthy();
    expect(screen.getByText('Da dầu, Da khô')).toBeTruthy();
    expect(screen.getByText('<script>alert(1)</script>')).toBeTruthy();
    expect(screen.getByText('Đã lưu trữ')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Khôi phục <script>alert(1)</script>' }),
    ).toBeTruthy();
  });

  it('shows the empty sentence', async () => {
    mockApi(routes([]));
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có trường tùy chỉnh.')).toBeTruthy();
    expect(screen.getByText('0/30 trường')).toBeTruthy();
  });

  it('adds a text field with a key suggested from the label and no options', async () => {
    const calls = mockApi(routes([], (c) => (c.method === 'POST' ? json(def(1), 201) : undefined)));
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.type(await screen.findByLabelText('Tên trường mới'), 'Nghề nghiệp');
    expect((screen.getByLabelText('Mã trường') as HTMLInputElement).value).toBe('nghe_nghiep');
    expect(screen.queryByLabelText('Các lựa chọn (mỗi dòng một lựa chọn)')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Thêm trường' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      path: '/customer-fields',
      body: { key: 'nghe_nghiep', label: 'Nghề nghiệp', type: 'text', sortOrder: 0 },
    });
    expect(Object.keys(calls.find((c) => c.method === 'POST')!.body).sort()).toEqual([
      'key',
      'label',
      'sortOrder',
      'type',
    ]);
  });

  it('puts a new field after the existing ones (max sortOrder + 1, archived included)', async () => {
    const calls = mockApi(
      routes([def(1), def(7, { archived: true })], (c) =>
        c.method === 'POST' ? json(def(9), 201) : undefined,
      ),
    );
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.type(await screen.findByLabelText('Tên trường mới'), 'Nghề nghiệp');
    await user.click(screen.getByRole('button', { name: 'Thêm trường' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body.sortOrder).toBe(8);
  });

  it('replaces the add form with the limit sentence at 30 fields, archived included', async () => {
    const calls = mockApi(
      routes(Array.from({ length: 30 }, (_, i) => def(i + 1, { archived: i === 0 }))),
    );
    renderScreen(<Page />);
    expect(await screen.findByText('Đã đủ 30 trường.')).toBeTruthy();
    expect(screen.getByText('30/30 trường')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Thêm trường' })).toBeNull();
    expect(screen.queryByLabelText('Tên trường mới')).toBeNull();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('adds a select field with its options and an edited key', async () => {
    const calls = mockApi(routes([], (c) => (c.method === 'POST' ? json(def(1), 201) : undefined)));
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.type(await screen.findByLabelText('Tên trường mới'), 'Loại da');
    await user.selectOptions(screen.getByLabelText('Kiểu'), 'Chọn một');
    await user.type(
      screen.getByLabelText('Các lựa chọn (mỗi dòng một lựa chọn)'),
      'Da dầu{Enter}Da khô{Enter}{Enter}Da dầu',
    );
    await user.clear(screen.getByLabelText('Mã trường'));
    await user.type(screen.getByLabelText('Mã trường'), 'loai_da');
    await user.click(screen.getByRole('button', { name: 'Thêm trường' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')?.body).toEqual({
      key: 'loai_da',
      label: 'Loại da',
      type: 'select',
      options: ['Da dầu', 'Da khô'],
      sortOrder: 0,
    });
  });

  it('does not call the API for a blank label or a select without options', async () => {
    const calls = mockApi(routes([]));
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: 'Thêm trường' }));
    expect(await screen.findByText('Thông tin trường chưa hợp lệ.')).toBeTruthy();
    await user.type(screen.getByLabelText('Tên trường mới'), 'Loại da');
    await user.selectOptions(screen.getByLabelText('Kiểu'), 'Chọn một');
    await user.click(screen.getByRole('button', { name: 'Thêm trường' }));
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('edits in place and sends only the changed label with the version', async () => {
    const calls = mockApi(
      routes([def(1)], (c) => (c.method === 'PATCH' ? json(def(1, { version: 4 })) : undefined)),
    );
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: 'Sửa Trường 1' }));
    const input = screen.getByLabelText('Tên trường');
    await user.clear(input);
    await user.type(input, 'Nghề');
    await user.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
      path: `/customer-fields/${uid(81)}`,
      body: { version: 3, label: 'Nghề' },
    });
  });

  it.each([
    ['Lưu trữ Trường 1', def(1), { version: 3, archived: true }],
    ['Khôi phục Trường 1', def(1, { archived: true }), { version: 3, archived: false }],
  ])('sends %s as a version and archived flag', async (name, item, body) => {
    const calls = mockApi(routes([item], (c) => (c.method === 'PATCH' ? json(item) : undefined)));
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')?.body).toEqual(body);
  });

  it.each([
    ['FIELD_KEY_TAKEN', 'Mã trường đã dùng.'],
    ['FIELD_LIMIT_REACHED', 'Đã đủ 30 trường.'],
  ])('shows %s as one sentence when adding', async (code, sentence) => {
    mockApi(routes([], (c) => (c.method === 'POST' ? problem(409, code) : undefined)));
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.type(await screen.findByLabelText('Tên trường mới'), 'Nghề nghiệp');
    await user.click(screen.getByRole('button', { name: 'Thêm trường' }));
    expect(await screen.findByText(sentence)).toBeTruthy();
  });

  it('shows the conflict sentence on edit and reloads the definitions', async () => {
    const calls = mockApi(
      routes([def(1)], (c) =>
        c.method === 'PATCH' ? problem(409, 'VERSION_CONFLICT') : undefined,
      ),
    );
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: 'Sửa Trường 1' }));
    await user.type(screen.getByLabelText('Tên trường'), 'x');
    await user.click(screen.getByRole('button', { name: 'Lưu' }));
    expect(await screen.findByText('Trường vừa được người khác sửa.')).toBeTruthy();
    const before = calls.filter((c) => c.path === '/customer-fields' && c.method === 'GET').length;
    await user.click(screen.getByRole('button', { name: 'Tải lại' }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.path === '/customer-fields' && c.method === 'GET').length,
      ).toBeGreaterThan(before),
    );
    expect(within(document.body).queryByText('Trường vừa được người khác sửa.')).toBeNull();
  });
});
