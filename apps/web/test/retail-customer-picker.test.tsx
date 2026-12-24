// @vitest-environment jsdom
// S25-05d; Q-90 (a); invariants 2, 7: the retail customer picker and quick add. The API is a
// scripted fetch; masked phones come from the list and quick add never forwards the detail phone.
import { act, cleanup, fireEvent, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { CustomerPicker, type PickedCustomer } from '../components/retail/customer-picker';
import {
  json,
  mockApi,
  polyfillDialog,
  problem,
  renderScreen,
  type Call,
} from './helpers/api-harness';

beforeAll(polyfillDialog);
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const FULL_PHONE = '0901234567';
const MASKED_1 = '09xx xxx 123';
const MASKED_2 = '09xx xxx 456';
const C1 = '0190b2c0-0000-7000-8000-000000000301';
const C2 = '0190b2c0-0000-7000-8000-000000000302';

const item = (over: Record<string, unknown> = {}) => ({
  id: C1,
  name: 'Nguyễn Lan',
  phone: MASKED_1,
  tags: [],
  source: 'manual',
  tier: 'new',
  stage: 'consulting',
  createdAt: '2026-12-19T01:00:00.000Z',
  avatarUrl: null,
  saleAssignees: [],
  ...over,
});
const TWO = [item(), item({ id: C2, name: 'Trần Minh', phone: MASKED_2 })];

/** The created detail carries the full phone (callers with customer.phone.full get it). */
const DETAIL = (over: Record<string, unknown> = {}) => ({
  id: C1,
  fullName: 'Khách Mới',
  displayName: null,
  phone: FULL_PHONE,
  ...over,
});

type Routes = (call: Call) => Response | Promise<Response | undefined> | undefined;

const twoItems: Routes = (call) =>
  call.method === 'GET' && call.path === '/customers'
    ? json({ items: TWO, nextCursor: null })
    : undefined;

function renderPicker(
  options: {
    canQuickAdd?: boolean;
    value?: PickedCustomer | null;
    disabled?: boolean;
    routes?: Routes;
  } = {},
) {
  const calls = mockApi(async (call) => {
    if (options.routes) {
      const response = await options.routes(call);
      if (response !== undefined) return response;
    }
    if (call.method === 'GET' && call.path === '/customers') {
      return json({ items: [], nextCursor: null });
    }
    return problem(500, 'UNEXPECTED');
  });
  const changes: (PickedCustomer | null)[] = [];
  function Harness() {
    const [value, setValue] = useState<PickedCustomer | null>(options.value ?? null);
    return (
      <CustomerPicker
        value={value}
        canQuickAdd={options.canQuickAdd ?? true}
        disabled={options.disabled}
        onChange={(customer) => {
          changes.push(customer);
          setValue(customer);
        }}
      />
    );
  }
  renderScreen(<Harness />);
  return { calls, changes };
}

async function openQuickAdd() {
  await userEvent.click(screen.getByRole('button', { name: 'Thêm khách nhanh' }));
  return within(screen.getByRole('dialog'));
}

const customerCalls = (calls: Call[]) =>
  calls.filter((call) => call.method === 'GET' && call.path === '/customers');

describe('CustomerPicker search', () => {
  it('shows the hint and makes no request for a one-character search', async () => {
    const { calls } = renderPicker();
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'a' } });
    expect(screen.getByText('Nhập ít nhất 2 ký tự tên hoặc SĐT.')).toBeTruthy();
    await act(async () => {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 350);
      });
    });
    expect(customerCalls(calls)).toHaveLength(0);
  });

  it('searches after the debounce and lists names with masked phones only', async () => {
    const { calls } = renderPicker({ routes: twoItems });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'an' } });
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    const [call] = customerCalls(calls);
    expect(call).toBeDefined();
    expect(new URLSearchParams(call!.search).get('q')).toBe('an');
    expect(options).toHaveLength(2);
    expect(options[0]!.textContent).toContain('Nguyễn Lan');
    expect(options[0]!.textContent).toContain(MASKED_1);
    expect(options[1]!.textContent).toContain('Trần Minh');
    expect(options[1]!.textContent).toContain(MASKED_2);
    expect(document.body.textContent).not.toMatch(/\d{9,}/);
  });

  it('moves the active option with ArrowDown and selects the second with Enter', async () => {
    const { changes } = renderPicker({ routes: twoItems });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'an' } });
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(changes).toEqual([{ id: C2, name: 'Trần Minh', phone: MASKED_2 }]);
  });

  it('wraps ArrowDown from the last option back to the first', async () => {
    renderPicker({ routes: twoItems });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'an' } });
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
  });

  it('selects the first option with Enter when none is active', async () => {
    const { changes } = renderPicker({ routes: twoItems });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'an' } });
    await screen.findAllByRole('option', {}, { timeout: 2000 });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(changes).toEqual([{ id: C1, name: 'Nguyễn Lan', phone: MASKED_1 }]);
  });

  it('selects an option on click', async () => {
    const { changes } = renderPicker({ routes: twoItems });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'an' } });
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    fireEvent.click(options[1]!);
    expect(changes).toEqual([{ id: C2, name: 'Trần Minh', phone: MASKED_2 }]);
  });

  it('ignores keys and clicks on results of an older query until the new query has results', async () => {
    const { changes } = renderPicker({
      routes: (call) => {
        if (call.method !== 'GET' || call.path !== '/customers') return undefined;
        const q = new URLSearchParams(call.search).get('q');
        return json({ items: q === 'tran minh' ? [TWO[1]] : TWO, nextCursor: null });
      },
    });
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'an' } });
    await screen.findAllByRole('option', {}, { timeout: 2000 });
    // Typed a newer query; its debounce has not fired yet.
    fireEvent.change(input, { target: { value: 'tran minh' } });
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(input.getAttribute('aria-expanded')).toBe('false');
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(changes).toEqual([]);
    // Once the new query settles, Enter picks the customer of the new query.
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    expect(options).toHaveLength(1);
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(changes).toEqual([{ id: C2, name: 'Trần Minh', phone: MASKED_2 }]);
  });

  it('clears the search with Escape', async () => {
    renderPicker({ routes: twoItems });
    const input = screen.getByRole('combobox') as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'an' } });
    await screen.findAllByRole('option', {}, { timeout: 2000 });
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input.value).toBe('');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('exposes combobox attributes, follows the active option and announces the count', async () => {
    renderPicker({ routes: twoItems });
    const input = screen.getByRole('combobox');
    expect(input.getAttribute('aria-autocomplete')).toBe('list');
    expect(input.getAttribute('aria-expanded')).toBe('false');
    fireEvent.change(input, { target: { value: 'an' } });
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    const listbox = screen.getByRole('listbox');
    expect(input.getAttribute('aria-controls')).toBe(listbox.id);
    expect(input.getAttribute('aria-expanded')).toBe('true');
    expect(input.getAttribute('aria-activedescendant')).toBeNull();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0]!.id);
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(input.getAttribute('aria-activedescendant')).toBe(options[1]!.id);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('2 khách phù hợp');
  });

  it('shows the selected chip and refocuses the search input after changing', async () => {
    const { changes } = renderPicker({
      value: { id: C1, name: 'Nguyễn Lan', phone: MASKED_1 },
    });
    expect(screen.getByText('Nguyễn Lan')).toBeTruthy();
    expect(screen.getByText(MASKED_1)).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Đổi khách' }));
    await waitFor(() => expect(screen.getByRole('combobox')).toBe(document.activeElement));
    expect(changes).toEqual([null]);
  });

  it('shows a danger notice with retry when the list fails', async () => {
    let attempts = 0;
    const { calls } = renderPicker({
      routes: (call) => {
        if (call.method === 'GET' && call.path === '/customers') {
          attempts += 1;
          return attempts === 1
            ? problem(500, 'INTERNAL_ERROR')
            : json({ items: TWO, nextCursor: null });
        }
        return undefined;
      },
    });
    fireEvent.change(screen.getByRole('combobox'), { target: { value: 'an' } });
    const alert = await screen.findByRole('alert', {}, { timeout: 2000 });
    expect(alert.textContent).toContain('Chưa tải được danh sách khách.');
    await userEvent.click(within(alert).getByRole('button', { name: 'Thử lại' }));
    const options = await screen.findAllByRole('option', {}, { timeout: 2000 });
    expect(options).toHaveLength(2);
    expect(customerCalls(calls)).toHaveLength(2);
  });
});

describe('QuickAddCustomer', () => {
  it('hides the quick add button without permission', () => {
    renderPicker({ canQuickAdd: false });
    expect(screen.queryByRole('button', { name: 'Thêm khách nhanh' })).toBeNull();
  });

  it.each([
    ['Khách Mới', '', 'Hãy nhập số điện thoại.'],
    ['', FULL_PHONE, 'Hãy nhập họ tên khách hàng.'],
  ])('validates name %j and phone %j before posting', async (name, phone, message) => {
    const { calls } = renderPicker();
    const dialog = await openQuickAdd();
    if (name) fireEvent.change(dialog.getByLabelText('Họ tên'), { target: { value: name } });
    if (phone) {
      fireEvent.change(dialog.getByLabelText('Số điện thoại'), { target: { value: phone } });
    }
    await userEvent.click(dialog.getByRole('button', { name: 'Tạo khách và chọn' }));
    const alert = dialog.getByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(0);
  });

  it('posts exactly fullName and phone, selects with phone null and never exposes the full number', async () => {
    const { calls, changes } = renderPicker({
      routes: (call) =>
        call.method === 'POST' && call.path === '/customers' ? json(DETAIL(), 201) : undefined,
    });
    const dialog = await openQuickAdd();
    fireEvent.change(dialog.getByLabelText('Họ tên'), { target: { value: 'Khách Mới' } });
    fireEvent.change(dialog.getByLabelText('Số điện thoại'), {
      target: { value: FULL_PHONE },
    });
    await userEvent.click(dialog.getByRole('button', { name: 'Tạo khách và chọn' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const posts = calls.filter((call) => call.method === 'POST');
    expect(posts).toHaveLength(1);
    expect(posts[0]!.path).toBe('/customers');
    expect(posts[0]!.body).toEqual({ fullName: 'Khách Mới', phone: FULL_PHONE });
    expect(changes).toEqual([{ id: C1, name: 'Khách Mới', phone: null }]);
    expect(screen.getByText('Khách Mới')).toBeTruthy();
    expect(document.body.textContent).not.toContain(FULL_PHONE);
    expect(document.body.innerHTML).not.toContain(FULL_PHONE);
  });

  it.each([
    ['no visible result', []],
    ['a masked result', TWO],
  ])('closes on 409 PHONE_EXISTS and re-searches the typed phone (%s)', async (_label, items) => {
    const { calls, changes } = renderPicker({
      routes: (call) => {
        if (call.method === 'POST' && call.path === '/customers') {
          return problem(409, 'PHONE_EXISTS');
        }
        if (call.method === 'GET' && call.path === '/customers') {
          return json({ items, nextCursor: null });
        }
        return undefined;
      },
    });
    const dialog = await openQuickAdd();
    fireEvent.change(dialog.getByLabelText('Họ tên'), { target: { value: 'Khách Mới' } });
    fireEvent.change(dialog.getByLabelText('Số điện thoại'), {
      target: { value: FULL_PHONE },
    });
    await userEvent.click(dialog.getByRole('button', { name: 'Tạo khách và chọn' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    const input = screen.getByRole('combobox') as HTMLInputElement;
    expect(input.value).toBe(FULL_PHONE);
    await waitFor(
      () => {
        const [call] = customerCalls(calls);
        expect(call).toBeDefined();
        expect(new URLSearchParams(call!.search).get('q')).toBe(FULL_PHONE);
      },
      { timeout: 2000 },
    );
    expect(changes).toHaveLength(0);
    if (items.length === 0) {
      expect(
        await screen.findByText('SĐT này đã có nhưng bạn không xem được hồ sơ đó.'),
      ).toBeTruthy();
    } else {
      expect(
        await screen.findByText('SĐT này đã có trong hệ thống. Hãy chọn khách trong danh sách.'),
      ).toBeTruthy();
      const options = await screen.findAllByRole('option');
      expect(options).toHaveLength(2);
      const option = options[0]!;
      expect(option.textContent).toContain('Nguyễn Lan');
      expect(option.textContent).toContain(MASKED_1);
      expect(option.textContent).not.toContain(FULL_PHONE);
      expect(document.body.textContent).not.toContain(FULL_PHONE);
    }
    expect(changes).toHaveLength(0);
  });

  it.each([
    [400, 'BAD_REQUEST', 'Số điện thoại không hợp lệ.'],
    [403, 'FORBIDDEN', 'Bạn không có quyền thêm khách.'],
    [500, 'INTERNAL_ERROR', 'Chưa lưu được. Hãy thử lại.'],
  ])('maps a %i quick add failure to its message', async (status, code, message) => {
    renderPicker({
      routes: (call) =>
        call.method === 'POST' && call.path === '/customers' ? problem(status, code) : undefined,
    });
    const dialog = await openQuickAdd();
    fireEvent.change(dialog.getByLabelText('Họ tên'), { target: { value: 'Khách Mới' } });
    fireEvent.change(dialog.getByLabelText('Số điện thoại'), {
      target: { value: FULL_PHONE },
    });
    await userEvent.click(dialog.getByRole('button', { name: 'Tạo khách và chọn' }));
    const alert = await dialog.findByRole('alert');
    expect(alert.textContent).toContain(message);
    expect(screen.getByRole('dialog')).toBeTruthy();
  });

  it('sends one POST when save is clicked twice before the response', async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { calls } = renderPicker({
      routes: async (call) => {
        if (call.method === 'POST' && call.path === '/customers') {
          await held;
          return json(DETAIL(), 201);
        }
        return undefined;
      },
    });
    const dialog = await openQuickAdd();
    fireEvent.change(dialog.getByLabelText('Họ tên'), { target: { value: 'Khách Mới' } });
    fireEvent.change(dialog.getByLabelText('Số điện thoại'), {
      target: { value: FULL_PHONE },
    });
    const save = dialog.getByRole('button', { name: 'Tạo khách và chọn' });
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1));
    fireEvent.click(save);
    expect(calls.filter((call) => call.method === 'POST')).toHaveLength(1);
    await act(async () => {
      release();
      await held;
    });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
