// @vitest-environment jsdom
// S3-18b; US-CUS-01, US-CUS-04; brainstorm §3.3; invariants 2, 3, 5, 7: the add-customer dialog and
// the duplicate hint on the list. The API is a scripted fetch; a 409 never names another customer.
import { cleanup, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Page from '../app/(main)/(app)/khach-hang/page';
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

const push = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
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
  push.mockClear();
  vi.stubGlobal('scrollTo', vi.fn());
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ALL = { all: true, branchIds: [], assigned: false, own: false };
const meWith = (permissions: Record<string, typeof ALL>) => ({ ...ownerMe, permissions });
const viewer = meWith({ 'customer.view': ALL });
const editor = meWith({ 'customer.view': ALL, 'customer.edit': ALL });
const BRANCH_Q1 = uid(2);
const NEW_ID = uid(80);

const side = (n: number, name: string | null, branch = 'Cơ sở Q1') => ({
  id: uid(n),
  name,
  phone: '09xx xxx 123',
  primaryBranch: { id: BRANCH_Q1, name: branch },
  version: 1,
});

function setup(
  me: unknown,
  over: (call: Call) => Response | undefined = () => undefined,
  pairs: unknown[] = [],
) {
  return mockApi((call) => {
    const custom = over(call);
    if (custom) return custom;
    if (call.path === '/me') return json(me);
    if (call.path === '/customer-tags') return json({ items: [] });
    if (call.path === '/customers/duplicates') return json({ items: pairs });
    if (call.path === '/customers' && call.method === 'GET')
      return json({ items: [], nextCursor: null });
    if (call.path === '/customers' && call.method === 'POST')
      return json({ id: NEW_ID, version: 1 }, 201);
    return undefined;
  });
}
const posts = (calls: Call[]) =>
  calls.filter((call) => call.path === '/customers' && call.method === 'POST');

async function openDialog() {
  await userEvent.click(await screen.findByRole('button', { name: 'Thêm khách hàng' }));
  return screen.findByRole('dialog', { name: 'Thêm khách hàng' });
}

describe('add customer dialog', () => {
  it('has no add button and never asks for duplicates without customer.edit', async () => {
    const calls = setup(viewer);
    renderScreen(<Page />);
    expect(await screen.findByText('Chưa có khách nào trong phạm vi của bạn.')).toBeTruthy();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByRole('button', { name: 'Thêm khách hàng' })).toBeNull();
    expect(calls.some((call) => call.path === '/customers/duplicates')).toBe(false);
  });

  it('creates the customer with the name and the chosen branch, no empty phone, then opens it', async () => {
    const calls = setup(editor);
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByLabelText(/Họ tên/), '  Lan Anh ');
    await userEvent.selectOptions(within(dialog).getByLabelText('Cơ sở chính'), BRANCH_Q1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu khách hàng' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith(`/khach-hang/${NEW_ID}`));
    expect(posts(calls)).toHaveLength(1);
    expect(posts(calls)[0]?.body).toEqual({ fullName: 'Lan Anh', primaryBranchId: BRANCH_Q1 });
    expect('phone' in (posts(calls)[0]?.body ?? {})).toBe(false);
  });

  it('sends the phone as typed when there is one', async () => {
    const calls = setup(editor);
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByLabelText(/Họ tên/), 'Lan');
    await userEvent.type(within(dialog).getByLabelText(/Số điện thoại/), '0912 345 678');
    await userEvent.selectOptions(within(dialog).getByLabelText('Cơ sở chính'), BRANCH_Q1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu khách hàng' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]?.body).toEqual({
      fullName: 'Lan',
      primaryBranchId: BRANCH_Q1,
      phone: '0912 345 678',
    });
  });

  it('preselects the only branch of a single-branch user', async () => {
    const one = meWith({ 'customer.view': ALL, 'customer.edit': ALL });
    const calls = setup({ ...one, branches: [{ id: BRANCH_Q1, name: 'Cơ sở Q1' }] });
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByLabelText(/Họ tên/), 'Lan');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu khách hàng' }));
    await waitFor(() => expect(posts(calls)).toHaveLength(1));
    expect(posts(calls)[0]?.body.primaryBranchId).toBe(BRANCH_Q1);
  });

  it('does not call the API for a blank name', async () => {
    const calls = setup(editor);
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByLabelText(/Họ tên/), '   ');
    await userEvent.selectOptions(within(dialog).getByLabelText('Cơ sở chính'), BRANCH_Q1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu khách hàng' }));
    expect(await within(dialog).findByText('Hãy nhập họ tên khách hàng.')).toBeTruthy();
    expect(posts(calls)).toEqual([]);
    expect(push).not.toHaveBeenCalled();
  });

  it('says the phone exists on 409 PHONE_EXISTS and shows nothing but the form', async () => {
    setup(editor, (call) =>
      call.method === 'POST' && call.path === '/customers'
        ? problem(409, 'PHONE_EXISTS')
        : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByLabelText(/Họ tên/), 'Lan');
    await userEvent.type(within(dialog).getByLabelText(/Số điện thoại/), '0912345678');
    await userEvent.selectOptions(within(dialog).getByLabelText('Cơ sở chính'), BRANCH_Q1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu khách hàng' }));
    expect(await within(dialog).findByText('Số điện thoại này đã có trong hệ thống.')).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
    expect(dialog.textContent).not.toContain(uid(61));
    expect(within(dialog).queryAllByRole('link')).toEqual([]);
  });

  it.each([
    [400, 'BAD_REQUEST', '0912', 'Số điện thoại không hợp lệ.'],
    [400, 'BAD_REQUEST', '', 'Thông tin chưa hợp lệ. Hãy kiểm tra lại.'],
    [403, 'PERMISSION_DENIED', '', 'Bạn không có quyền thêm khách ở cơ sở này.'],
    [404, 'NOT_FOUND', '', 'Bạn không có quyền thêm khách ở cơ sở này.'],
  ])('maps %i %s (phone %j) to its sentence', async (status, code, phone, sentence) => {
    setup(editor, (call) =>
      call.method === 'POST' && call.path === '/customers' ? problem(status, code) : undefined,
    );
    renderScreen(<Page />);
    const dialog = await openDialog();
    await userEvent.type(within(dialog).getByLabelText(/Họ tên/), 'Lan');
    if (phone) await userEvent.type(within(dialog).getByLabelText(/Số điện thoại/), phone);
    await userEvent.selectOptions(within(dialog).getByLabelText('Cơ sở chính'), BRANCH_Q1);
    await userEvent.click(within(dialog).getByRole('button', { name: 'Lưu khách hàng' }));
    expect(await within(dialog).findByText(sentence)).toBeTruthy();
    expect(push).not.toHaveBeenCalled();
  });
});

describe('duplicate hint', () => {
  it('shows nothing for no pairs', async () => {
    setup(editor);
    renderScreen(<Page />);
    await screen.findByRole('button', { name: 'Thêm khách hàng' });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(screen.queryByText(/cặp hồ sơ có thể trùng/)).toBeNull();
  });

  it('counts the pairs, lists them in a dialog and links the first side, with no merge button', async () => {
    const pairs = [
      { customers: [side(61, 'Lan'), side(62, null, 'Cơ sở Q3')], reason: 'phone' },
      { customers: [side(63, 'Hoa'), side(64, 'Hoa B')], reason: 'phone' },
    ];
    const calls = setup(editor, () => undefined, pairs);
    renderScreen(<Page />);
    expect(
      await screen.findByText('Có 2 cặp hồ sơ có thể trùng (cùng số điện thoại).'),
    ).toBeTruthy();
    expect(calls.some((call) => call.path === '/customers/duplicates')).toBe(true);
    await userEvent.click(screen.getByRole('button', { name: 'Xem và gộp' }));
    const dialog = await screen.findByRole('dialog', { name: /trùng/i });
    expect(within(dialog).getByText('Khách chưa có tên')).toBeTruthy();
    expect(within(dialog).getAllByText('09xx xxx 123').length).toBe(4);
    expect(within(dialog).getByText('Cơ sở Q3')).toBeTruthy();
    const links = within(dialog).getAllByRole('link', { name: 'Mở hồ sơ' });
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      `/khach-hang/${uid(61)}`,
      `/khach-hang/${uid(63)}`,
    ]);
    expect(within(dialog).queryByRole('button', { name: /Gộp/ })).toBeNull();
  });
});
