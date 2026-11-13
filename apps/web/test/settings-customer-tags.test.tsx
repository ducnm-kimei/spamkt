// @vitest-environment jsdom
// S3-18m: Settings -> customer data -> tag catalogue and consent text version (US-CUS-03,
// US-CUS-06, brainstorm §3.16; invariants 2, 3, 7). Display rules only; the API checks every call.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/cai-dat/du-lieu-khach/page';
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
const me = { ...ownerMe, permissions: { ...ownerMe.permissions, 'customer.view': ALL } };
const tag = (n: number, over: Record<string, unknown> = {}) => ({
  id: uid(90 + n),
  name: `Nhãn ${n}`,
  color: 'rose',
  archived: false,
  updatedAt: '2026-11-01T00:00:00.000Z',
  ...over,
});

function routes(
  items: unknown[],
  extra?: (c: Call) => Response | undefined,
  version: string | null = null,
) {
  return (c: Call) => {
    if (c.path === '/me') return json(me);
    if (c.path === '/tenant' && c.method === 'GET')
      return json({ name: 'Spa Hoa Mai', settings: { consentTextVersion: version } });
    if (c.path === '/customer-fields') return json({ items: [] });
    if (c.path === '/customer-tags' && c.method === 'GET') return json({ items });
    return extra?.(c);
  };
}

describe('customer tag catalogue', () => {
  it('lists tags with archived state, count and the raw name', async () => {
    mockApi(routes([tag(1), tag(2, { archived: true, name: '<script>' })]));
    renderScreen(<Page />);
    expect(await screen.findByRole('heading', { name: 'Nhãn khách hàng' })).toBeTruthy();
    expect(await screen.findByText('2/100 nhãn')).toBeTruthy();
    expect(screen.getByText('<script>')).toBeTruthy();
    expect(screen.getByText('Đã lưu trữ')).toBeTruthy();
  });

  it('adds a tag with POST /customer-tags { name, color }', async () => {
    const calls = mockApi(routes([], (c) => (c.method === 'POST' ? json(tag(1), 201) : undefined)));
    const user = userEvent.setup();
    renderScreen(<Page />);
    const form = within(await screen.findByRole('form', { name: 'Thêm nhãn' }));
    await user.type(form.getByLabelText('Tên nhãn mới'), '<script>');
    await user.selectOptions(form.getByLabelText('Màu nhãn'), 'sky');
    await user.click(form.getByRole('button', { name: 'Thêm nhãn' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'POST')).toBe(true));
    expect(calls.find((c) => c.method === 'POST')).toMatchObject({
      path: '/customer-tags',
      body: { name: '<script>', color: 'sky' },
    });
  });

  it('renames a tag with PATCH { name }', async () => {
    const calls = mockApi(
      routes([tag(1)], (c) => (c.method === 'PATCH' ? json(tag(1), 200) : undefined)),
    );
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: 'Sửa Nhãn 1' }));
    const input = screen.getByLabelText('Tên nhãn');
    await user.clear(input);
    await user.type(input, 'VIP mới');
    await user.click(screen.getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({
      path: `/customer-tags/${uid(91)}`,
      body: { name: 'VIP mới' },
    });
  });

  it.each([
    ['archives', tag(1), 'Lưu trữ Nhãn 1', true],
    ['restores', tag(1, { archived: true }), 'Khôi phục Nhãn 1', false],
  ])('%s a tag with PATCH { archived }', async (_n, item, label, archived) => {
    const calls = mockApi(
      routes([item], (c) => (c.method === 'PATCH' ? json(item, 200) : undefined)),
    );
    const user = userEvent.setup();
    renderScreen(<Page />);
    await user.click(await screen.findByRole('button', { name: label }));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ body: { archived } });
  });

  it.each([
    ['TAG_NAME_TAKEN', 'Tên nhãn đã có.'],
    ['TAG_LIMIT_REACHED', 'Đã đủ 100 nhãn.'],
  ])('shows its own sentence for %s', async (code, sentence) => {
    mockApi(routes([], (c) => (c.method === 'POST' ? problem(409, code) : undefined)));
    const user = userEvent.setup();
    renderScreen(<Page />);
    const form = within(await screen.findByRole('form', { name: 'Thêm nhãn' }));
    await user.type(form.getByLabelText('Tên nhãn mới'), 'VIP');
    await user.click(form.getByRole('button', { name: 'Thêm nhãn' }));
    expect(await screen.findByText(sentence)).toBeTruthy();
  });
});

describe('consent text version card', () => {
  const card = async () =>
    within(await screen.findByRole('form', { name: 'Văn bản đồng ý dữ liệu da & sức khỏe' }));

  it('shows "Chưa cài" when no version is set and offers no delete button', async () => {
    mockApi(routes([], undefined, null));
    renderScreen(<Page />);
    const c = await card();
    expect(await screen.findByText('Chưa cài')).toBeTruthy();
    expect(c.queryByRole('button', { name: /xóa|xoá|gỡ/i })).toBeNull();
  });

  it('rejects a malformed version without calling the API', async () => {
    const calls = mockApi(routes([], undefined, null));
    const user = userEvent.setup();
    renderScreen(<Page />);
    const c = await card();
    await user.type(c.getByLabelText('Phiên bản văn bản'), 'v 1');
    await user.click(c.getByRole('button', { name: 'Lưu phiên bản văn bản' }));
    expect(await screen.findByText(/Phiên bản chưa đúng mẫu/)).toBeTruthy();
    expect(calls.some((x) => x.path === '/tenant' && x.method === 'PATCH')).toBe(false);
  });

  it('saves a valid version with PATCH /tenant { consentTextVersion }', async () => {
    const calls = mockApi(
      routes([], (c) => (c.method === 'PATCH' ? json({ name: 'x' }) : undefined), 'v0'),
    );
    const user = userEvent.setup();
    renderScreen(<Page />);
    const c = await card();
    expect(await screen.findByText('v0')).toBeTruthy();
    await user.type(c.getByLabelText('Phiên bản văn bản'), 'v1');
    await user.click(c.getByRole('button', { name: 'Lưu phiên bản văn bản' }));
    await waitFor(() => expect(calls.some((x) => x.method === 'PATCH')).toBe(true));
    const patch = calls.find((x) => x.method === 'PATCH')!;
    expect(patch.path).toBe('/tenant');
    expect(patch.body).toEqual({ consentTextVersion: 'v1' });
  });
  it('shows a load error, hides "Chưa cài" and blocks saving when GET /tenant fails', async () => {
    const calls = mockApi((c) => {
      if (c.path === '/tenant' && c.method === 'GET') return problem(500, 'INTERNAL_ERROR');
      return routes([])(c);
    });
    const user = userEvent.setup();
    renderScreen(<Page />);
    const c = await card();
    expect(await screen.findByText(/Chưa đọc được phiên bản hiện tại/)).toBeTruthy();
    expect(screen.queryByText('Chưa cài')).toBeNull();
    await user.type(c.getByLabelText('Phiên bản văn bản'), 'v1');
    await user.click(c.getByRole('button', { name: 'Lưu phiên bản văn bản' }));
    expect(calls.some((x) => x.path === '/tenant' && x.method === 'PATCH')).toBe(false);
  });
});
