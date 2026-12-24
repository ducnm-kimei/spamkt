// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductCombobox } from '../components/inventory/product-combobox';
import { ProductSelect } from '../components/inventory/stock-pickers';
import type { Product } from '../lib/inventory/products';
import { json, mockApi, problem, renderScreen, uid, type Call } from './helpers/api-harness';

const vt1: Product = {
  id: uid(60),
  code: 'VT01',
  name: 'Tinh chất',
  kind: 'consumable',
  baseUnit: 'ml',
  category: null,
  status: 'active',
  archivedAt: null,
  version: 1,
  imageUrl: null,
  hasImage: false,
  units: [],
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-01T00:00:00Z',
};
const vt2: Product = { ...vt1, id: uid(61), code: 'VT02', name: 'Mặt nạ' };

function productApi(handler?: (call: Call) => Response | Promise<Response> | undefined) {
  return mockApi((call) => {
    if (call.path === '/inventory/products') {
      return handler?.(call) ?? json({ items: [vt1, vt2], nextCursor: null });
    }
    return undefined;
  });
}
const productCalls = (calls: Call[]) => calls.filter((call) => call.path === '/inventory/products');
const params = (call: Call) => Object.fromEntries(new URLSearchParams(call.search));

function ProductHarness({
  allowAll = true,
  status = 'all' as const,
  initial = null,
  onChange,
}: {
  allowAll?: boolean;
  status?: 'active' | 'all';
  initial?: Product | null;
  onChange?: (product: Product | null) => void;
}) {
  const [value, setValue] = useState<Product | null>(initial);
  return (
    <>
      <ProductSelect
        id="product"
        label="Sản phẩm"
        value={value}
        status={status}
        allowAll={allowAll}
        onChange={(next) => {
          setValue(next);
          onChange?.(next);
        }}
      />
      <button type="button">Sau</button>
      <button type="button">Ngoài</button>
    </>
  );
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function flush() {
  for (let i = 0; i < 4; i += 1) {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
    });
  }
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('product combobox', () => {
  it('renders one combobox with a label and no select or searchbox', () => {
    productApi();
    renderScreen(<ProductHarness />);
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    expect(screen.getAllByRole('combobox')).toHaveLength(1);
    expect(document.querySelector('select')).toBeNull();
    expect(screen.queryByRole('searchbox')).toBeNull();
    expect(combo.getAttribute('aria-expanded')).toBe('false');
    expect(combo.getAttribute('aria-autocomplete')).toBe('list');
    expect(combo.getAttribute('aria-controls')).toBe('product-listbox');
  });

  it('debounces the search query by 250 ms and forwards the product status', async () => {
    vi.useFakeTimers();
    const calls = productApi((call) =>
      json({
        items: params(call).q === 'vt' ? [vt1] : [vt1, vt2],
        nextCursor: null,
      }),
    );
    renderScreen(<ProductHarness />);
    await flush();
    expect(productCalls(calls)).toHaveLength(1);
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    fireEvent.click(combo);
    await flush();
    fireEvent.change(combo, { target: { value: 'v' } });
    fireEvent.change(combo, { target: { value: 'vt' } });
    await flush();
    expect(productCalls(calls)).toHaveLength(1);
    await advance(249);
    await flush();
    expect(productCalls(calls)).toHaveLength(1);
    await advance(1);
    await flush();
    expect(productCalls(calls)).toHaveLength(2);
    expect(params(productCalls(calls)[1]!)).toEqual({ limit: '50', status: 'all', q: 'vt' });
    expect(screen.getByRole('option', { name: 'VT01 · Tinh chất' })).toBeTruthy();
  });

  it('shows the first page on focus without a q parameter', async () => {
    const calls = productApi();
    renderScreen(<ProductHarness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await screen.findByRole('option', { name: 'VT01 · Tinh chất' })).toBeTruthy();
    expect(screen.getByRole('option', { name: 'VT02 · Mặt nạ' })).toBeTruthy();
    expect(productCalls(calls).map(params)).toEqual([{ limit: '50', status: 'all' }]);
    expect(screen.getByRole('status').textContent).toBe('2 kết quả');
  });

  it('moves the active option with arrow keys and selects it with Enter', async () => {
    productApi();
    const onChange = vi.fn();
    renderScreen(<ProductHarness onChange={onChange} />);
    const user = userEvent.setup();
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    await user.click(combo);
    await screen.findByRole('option', { name: 'VT01 · Tinh chất' });
    await user.keyboard('{ArrowDown}');
    expect(combo.getAttribute('aria-activedescendant')).toBe(`product-opt-${vt1.id}`);
    await user.keyboard('{ArrowDown}');
    expect(combo.getAttribute('aria-activedescendant')).toBe(`product-opt-${vt2.id}`);
    await user.keyboard('{ArrowUp}');
    expect(combo.getAttribute('aria-activedescendant')).toBe(`product-opt-${vt1.id}`);
    expect(onChange).not.toHaveBeenCalled();
    await user.keyboard('{Enter}');
    expect(onChange).toHaveBeenCalledWith(vt1);
    expect((combo as HTMLInputElement).value).toBe('VT01 · Tinh chất');
    expect(combo.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('selects an option with a mouse click', async () => {
    productApi();
    const onChange = vi.fn();
    renderScreen(<ProductHarness onChange={onChange} />);
    const user = userEvent.setup();
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    await user.click(combo);
    await user.click(await screen.findByRole('option', { name: 'VT02 · Mặt nạ' }));
    expect(onChange).toHaveBeenCalledWith(vt2);
    expect((combo as HTMLInputElement).value).toBe('VT02 · Mặt nạ');
    expect(combo.getAttribute('aria-expanded')).toBe('false');
  });

  it('clears the selection with the clear button and shows the all-products placeholder', async () => {
    productApi();
    const onChange = vi.fn();
    renderScreen(<ProductHarness initial={vt1} onChange={onChange} />);
    const user = userEvent.setup();
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    expect((combo as HTMLInputElement).value).toBe('VT01 · Tinh chất');
    await user.click(screen.getByRole('button', { name: 'Bỏ chọn sản phẩm' }));
    expect(onChange).toHaveBeenCalledWith(null);
    expect((combo as HTMLInputElement).value).toBe('');
    expect(combo.getAttribute('placeholder')).toBe('Tất cả sản phẩm');
    expect(document.activeElement).toBe(combo);
    expect(screen.queryByRole('button', { name: 'Bỏ chọn sản phẩm' })).toBeNull();
  });

  it('uses the search placeholder when all products are not allowed', () => {
    productApi();
    renderScreen(<ProductHarness allowAll={false} status="active" />);
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    expect(combo.getAttribute('placeholder')).toBe('Tìm theo mã hoặc tên');
  });

  it('shows loading while the product list is pending', async () => {
    const pending = deferredResponse();
    productApi(() => pending.promise);
    renderScreen(<ProductHarness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(screen.getByText('Đang tải sản phẩm…')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => pending.resolve(json({ items: [vt1], nextCursor: null })));
    expect(await screen.findByRole('option', { name: 'VT01 · Tinh chất' })).toBeTruthy();
  });

  it('shows an error and refetches on retry', async () => {
    let fail = true;
    const calls = productApi(() =>
      fail ? problem(500, 'INTERNAL_ERROR') : json({ items: [vt1], nextCursor: null }),
    );
    renderScreen(<ProductHarness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await screen.findByText('Không tải được danh sách sản phẩm.')).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    fail = false;
    await user.click(screen.getByRole('button', { name: 'Thử lại' }));
    expect(await screen.findByRole('option', { name: 'VT01 · Tinh chất' })).toBeTruthy();
    expect(productCalls(calls)).toHaveLength(2);
  });

  it('shows the empty text and no result count when there are no matches', async () => {
    productApi(() => json({ items: [], nextCursor: null }));
    renderScreen(<ProductHarness />);
    const user = userEvent.setup();
    await user.click(screen.getByRole('combobox', { name: 'Sản phẩm' }));
    expect(await screen.findByText('Không tìm thấy sản phẩm phù hợp.')).toBeTruthy();
    expect(screen.queryByText(/kết quả/)).toBeNull();
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('closes with Escape, Tab and an outside click while keeping the selection', async () => {
    productApi();
    const onChange = vi.fn();
    renderScreen(<ProductHarness onChange={onChange} />);
    const user = userEvent.setup();
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    await user.click(combo);
    await user.click(await screen.findByRole('option', { name: 'VT01 · Tinh chất' }));

    await user.click(combo);
    await user.type(combo, 'vt');
    expect((combo as HTMLInputElement).value).toBe('vt');
    await user.keyboard('{Escape}');
    expect(combo.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect((combo as HTMLInputElement).value).toBe('VT01 · Tinh chất');
    expect(onChange).toHaveBeenLastCalledWith(vt1);

    await user.click(combo);
    expect(combo.getAttribute('aria-expanded')).toBe('true');
    await user.tab();
    expect(combo.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).not.toBe(combo);

    await user.click(combo);
    expect(combo.getAttribute('aria-expanded')).toBe('true');
    await user.click(screen.getByRole('button', { name: 'Ngoài' }));
    expect(combo.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect((combo as HTMLInputElement).value).toBe('VT01 · Tinh chất');
  });

  it('keeps the selected product as a selected option when results omit it', async () => {
    vi.useFakeTimers();
    const calls = productApi((call) =>
      json({ items: params(call).q ? [] : [vt1], nextCursor: null }),
    );
    renderScreen(<ProductHarness initial={vt1} />);
    await flush();
    const combo = screen.getByRole('combobox', { name: 'Sản phẩm' });
    fireEvent.click(combo);
    await flush();
    expect(
      screen.getByRole('option', { name: 'VT01 · Tinh chất' }).getAttribute('aria-selected'),
    ).toBe('true');
    fireEvent.change(combo, { target: { value: 'khác' } });
    await advance(250);
    await flush();
    expect(productCalls(calls).some((call) => params(call).q === 'khác')).toBe(true);
    const kept = screen.getByRole('option', { name: 'VT01 · Tinh chất' });
    expect(kept.getAttribute('aria-selected')).toBe('true');
  });

  it('disables the input and links the disabled hint by aria-describedby', () => {
    renderScreen(
      <ProductCombobox
        id="supplier-product"
        label="Vật tư"
        selected={null}
        onSelect={vi.fn()}
        options={[]}
        query=""
        onQueryChange={vi.fn()}
        isLoading={false}
        isError={false}
        onRetry={vi.fn()}
        emptyText="Không có"
        disabled
        disabledHint="Chưa chọn dịch vụ"
      />,
    );
    const combo = screen.getByRole('combobox', { name: 'Vật tư' });
    expect((combo as HTMLInputElement).disabled).toBe(true);
    expect(combo.getAttribute('aria-describedby')).toContain('supplier-product-hint');
    expect(document.getElementById('supplier-product-hint')?.textContent).toBe('Chưa chọn dịch vụ');
  });

  it('hides the clear button when clearable is false', () => {
    renderScreen(
      <ProductCombobox
        id="norm-product"
        label="Sản phẩm"
        selected={{ id: vt1.id, label: 'Tinh chất · ml' }}
        onSelect={vi.fn()}
        options={[{ id: vt1.id, label: 'Tinh chất', meta: 'VT01 · ml' }]}
        query=""
        onQueryChange={vi.fn()}
        isLoading={false}
        isError={false}
        onRetry={vi.fn()}
        emptyText="Không có"
        clearable={false}
      />,
    );
    expect(screen.queryByRole('button', { name: 'Bỏ chọn sản phẩm' })).toBeNull();
    expect((screen.getByRole('combobox', { name: 'Sản phẩm' }) as HTMLInputElement).value).toBe(
      'Tinh chất · ml',
    );
  });
});
