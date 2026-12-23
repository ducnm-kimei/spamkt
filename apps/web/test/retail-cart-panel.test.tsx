// @vitest-environment jsdom
// S25-05: retail cart panel and checkout bar. The API is a scripted fetch; no real service is
// reached. Stock values are client-side hints over lot balances and the server stays the authority.
import type { StockBalance } from '@spamkt/shared';
import { cleanup, fireEvent, screen, within } from '@testing-library/react';
import { useState, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CartPanel, lockedKeysOf } from '../components/retail/cart-panel';
import { CheckoutBar } from '../components/retail/checkout-bar';
import type { Warehouse } from '../lib/inventory/warehouses';
import {
  EMPTY_CART,
  addProduct,
  addVoucher,
  addService,
  setPriceText,
  setQuantity,
  type Cart,
} from '../lib/retail/cart';
import type { BlockReason } from '../lib/retail/sale-view';
import type { ShortageHint } from '../lib/retail/stock';
import { json, mockApi, problem, renderScreen } from './helpers/api-harness';

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

const BRANCH = '0190b2c0-0000-7000-8000-000000000101';
const W1 = '0190b2c0-0000-7000-8000-000000000111';
const W2 = '0190b2c0-0000-7000-8000-000000000112';
const P1 = '0190b2c0-0000-7000-8000-000000000121';
const S1 = '0190b2c0-0000-7000-8000-000000000131';

const warehouse = (over: Partial<Warehouse> = {}): Warehouse => ({
  id: W1,
  name: 'Kho Q1',
  branchId: BRANCH,
  isDefault: true,
  status: 'active',
  archivedAt: null,
  version: 1,
  createdAt: '2026-01-01T00:00:00Z',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const balance = (over: Partial<StockBalance> = {}): StockBalance => ({
  warehouseId: W2,
  productId: P1,
  productCode: 'SP01',
  productName: 'Kem dưỡng',
  baseUnit: 'Chai',
  lotCode: 'B1',
  expiryDate: null,
  quantity: '1',
  updatedAt: '2026-01-01T00:00:00Z',
  ...over,
});

const productInput = (over: Partial<Parameters<typeof addProduct>[1]> = {}) => ({
  id: P1,
  code: 'SP01',
  name: 'Kem dưỡng',
  baseUnit: 'Chai',
  salePriceVnd: 150_000,
  ...over,
});

function cartWithProduct(
  over: { quantity?: number; priceText?: string; salePriceVnd?: number | null } = {},
): Cart {
  const salePriceVnd = 'salePriceVnd' in over ? (over.salePriceVnd ?? null) : 150_000;
  let cart = addProduct(EMPTY_CART, productInput({ salePriceVnd }));
  const key = cart[0]!.key;
  if (over.quantity !== undefined) cart = setQuantity(cart, key, over.quantity);
  if (over.priceText !== undefined) cart = setPriceText(cart, key, over.priceText);
  return cart;
}

function CartHarness({
  initial,
  sellableOf = () => null,
  shortages = [],
  defaultWarehouseId = W1,
  canManageTransfer = false,
  onChange,
  onAnnounce,
}: {
  initial: Cart;
  sellableOf?: (productId: string) => number | null;
  shortages?: readonly ShortageHint[];
  defaultWarehouseId?: string | null;
  canManageTransfer?: boolean;
  onChange?: (next: Cart) => void;
  onAnnounce?: (text: string) => void;
}) {
  const [cart, setCart] = useState<Cart>(initial);
  return (
    <CartPanel
      cart={cart}
      onChange={(next) => {
        onChange?.(next);
        setCart(next);
      }}
      sellableOf={sellableOf}
      shortages={shortages}
      defaultWarehouseId={defaultWarehouseId}
      canManageTransfer={canManageTransfer}
      onAnnounce={onAnnounce ?? (() => undefined)}
    />
  );
}

interface CartOptions {
  sellableOf?: (productId: string) => number | null;
  shortages?: readonly ShortageHint[];
  defaultWarehouseId?: string | null;
  canManageTransfer?: boolean;
}

function renderCartPanel(initial: Cart, options: CartOptions = {}) {
  const onChange = vi.fn();
  const onAnnounce = vi.fn();
  const calls = mockApi((call) => {
    if (call.path === '/inventory/warehouses') {
      return json({
        items: [
          warehouse({ id: W1, name: 'Kho Q1', isDefault: true }),
          warehouse({ id: W2, name: 'Kho B', isDefault: false }),
        ],
        nextCursor: null,
      });
    }
    if (call.path === '/inventory/balances') {
      return json({
        items: [
          balance({ warehouseId: W1, quantity: '3' }),
          balance({ warehouseId: W2, lotCode: 'B1', quantity: '12' }),
        ],
        nextCursor: null,
      });
    }
    return problem(500, 'UNEXPECTED');
  });
  renderScreen(
    <CartHarness initial={initial} onChange={onChange} onAnnounce={onAnnounce} {...options} />,
  );
  return { calls, onChange, onAnnounce };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('CartPanel quantity', () => {
  it('steps the quantity with + and - and keeps product names in labels', () => {
    const { onChange, onAnnounce } = renderCartPanel(cartWithProduct({ quantity: 1 }));
    const input = screen.getByLabelText('Số lượng Kem dưỡng') as HTMLInputElement;
    expect(input.value).toBe('1');
    expect(screen.getByRole('button', { name: 'Giảm số lượng Kem dưỡng' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Tăng số lượng Kem dưỡng' })).toBeTruthy();
    expect(screen.getByLabelText('Giá Kem dưỡng')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Xóa Kem dưỡng' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Tăng số lượng Kem dưỡng' }));
    expect(input.value).toBe('2');
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ quantity: 2 })]);
    expect(onAnnounce).toHaveBeenLastCalledWith('Kem dưỡng: số lượng 2');

    fireEvent.click(screen.getByRole('button', { name: 'Giảm số lượng Kem dưỡng' }));
    fireEvent.click(screen.getByRole('button', { name: 'Giảm số lượng Kem dưỡng' }));
    expect(input.value).toBe('1');
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ quantity: 1 })]);
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it('caps the stepper at 999', () => {
    const { onChange } = renderCartPanel(cartWithProduct({ quantity: 999 }));
    const input = screen.getByLabelText('Số lượng Kem dưỡng') as HTMLInputElement;
    fireEvent.click(screen.getByRole('button', { name: 'Tăng số lượng Kem dưỡng' }));
    expect(input.value).toBe('999');
    expect(onChange).not.toHaveBeenCalled();
  });

  it('commits typed integers and restores the cart value on blur for 0 and abc', () => {
    const { onChange, onAnnounce } = renderCartPanel(cartWithProduct({ quantity: 2 }));
    const input = screen.getByLabelText('Số lượng Kem dưỡng') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '12' } });
    expect(input.value).toBe('12');
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ quantity: 12 })]);
    expect(onAnnounce).toHaveBeenLastCalledWith('Kem dưỡng: số lượng 12');

    onChange.mockClear();
    fireEvent.change(input, { target: { value: '0' } });
    expect(onChange).not.toHaveBeenCalled();
    expect(input.value).toBe('0');
    fireEvent.blur(input);
    expect(input.value).toBe('12');

    fireEvent.change(input, { target: { value: 'abc' } });
    expect(onChange).not.toHaveBeenCalled();
    fireEvent.blur(input);
    expect(input.value).toBe('12');
  });
});

describe('CartPanel price', () => {
  it('edits the price and recomputes the line total and cart total', () => {
    renderCartPanel(cartWithProduct({ quantity: 2, salePriceVnd: null }));
    const price = screen.getByLabelText('Giá Kem dưỡng') as HTMLInputElement;
    expect(price.getAttribute('aria-invalid')).toBe('true');
    const error = screen.getByText('Hãy nhập giá hợp lệ (đồng).');
    expect(price.getAttribute('aria-describedby')).toBe(error.id);
    expect(screen.queryByText('Tổng cộng')).toBeNull();

    fireEvent.change(price, { target: { value: '150.000' } });
    expect(price.value).toBe('150.000');
    expect(price.getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByText('Hãy nhập giá hợp lệ (đồng).')).toBeNull();
    expect(screen.getAllByText('300.000đ')).toHaveLength(2);
    expect(screen.getByText('Tổng cộng')).toBeTruthy();
  });

  it.each(['', '12a'])('marks price %j invalid, links the error and hides the total', (text) => {
    renderCartPanel(cartWithProduct({ quantity: 2, priceText: '150000' }));
    const price = screen.getByLabelText('Giá Kem dưỡng') as HTMLInputElement;
    fireEvent.change(price, { target: { value: text } });
    expect(price.getAttribute('aria-invalid')).toBe('true');
    const error = screen.getByText('Hãy nhập giá hợp lệ (đồng).');
    expect(price.getAttribute('aria-describedby')).toBe(error.id);
    expect(screen.queryByText('Tổng cộng')).toBeNull();
  });

  it('accepts 0 and reports a line total over the limit', () => {
    renderCartPanel(cartWithProduct({ quantity: 1, priceText: '150000' }));
    const price = screen.getByLabelText('Giá Kem dưỡng') as HTMLInputElement;
    fireEvent.change(price, { target: { value: '0' } });
    expect(price.getAttribute('aria-invalid')).toBe('false');
    expect(screen.queryByText('Hãy nhập giá hợp lệ (đồng).')).toBeNull();
    expect(screen.getAllByText('0đ')).toHaveLength(2);

    fireEvent.change(price, { target: { value: '2147483647' } });
    fireEvent.click(screen.getByRole('button', { name: 'Tăng số lượng Kem dưỡng' }));
    const error = screen.getByText('Thành tiền vượt mức cho phép.');
    expect(price.getAttribute('aria-invalid')).toBe('true');
    expect(price.getAttribute('aria-describedby')).toBe(error.id);
    expect(screen.queryByText('Tổng cộng')).toBeNull();
  });
});

describe('CartPanel stock lock', () => {
  const row = () => screen.getByLabelText('Số lượng Kem dưỡng').closest('li')!;

  it('locks a short line, lists other warehouses and links to transfer, then unlocks at 3', async () => {
    const { calls } = renderCartPanel(cartWithProduct({ quantity: 5, priceText: '180000' }), {
      sellableOf: () => 3,
      canManageTransfer: true,
    });
    await within(row()).findByText('Kho B: còn 12');
    const qty = () => screen.getByLabelText('Số lượng Kem dưỡng');
    expect(row().getAttribute('aria-invalid')).toBeNull();
    expect(qty().getAttribute('aria-invalid')).toBe('true');
    const lockText = within(row())
      .getByText(/Chỉ còn 3/)
      .closest('p')!;
    expect(qty().getAttribute('aria-describedby')).toBe(lockText.id);
    expect(within(row()).getByText(/Chỉ còn 3/)).toBeTruthy();
    const link = within(row()).getByRole('link', { name: 'Chuyển kho' });
    expect(link.getAttribute('href')).toBe('/kho/phieu');
    const balanceCall = calls.find((call) => call.path === '/inventory/balances');
    expect(balanceCall).toBeDefined();
    expect(new URLSearchParams(balanceCall!.search).get('productId')).toBe(P1);

    fireEvent.change(screen.getByLabelText('Số lượng Kem dưỡng'), {
      target: { value: '3' },
    });
    expect(qty().getAttribute('aria-invalid')).toBeNull();
    expect(qty().getAttribute('aria-describedby')).toBeNull();
    expect(within(row()).queryByText(/Chỉ còn/)).toBeNull();
    expect(within(row()).queryByRole('link', { name: 'Chuyển kho' })).toBeNull();
  });

  it('shows an ask-manager text instead of a link without inventory.manage', async () => {
    renderCartPanel(cartWithProduct({ quantity: 5, priceText: '180000' }), {
      sellableOf: () => 3,
      canManageTransfer: false,
    });
    await within(row()).findByText('Kho B: còn 12');
    expect(within(row()).queryByRole('link', { name: 'Chuyển kho' })).toBeNull();
    expect(within(row()).getByText('Hãy nhờ quản lý chuyển kho.')).toBeTruthy();
  });

  it('lockedKeysOf honors shortage hints and never locks unknown stock', () => {
    const cart = cartWithProduct({ quantity: 5 });
    const key = cart[0]!.key;
    expect(lockedKeysOf(cart, () => 3, []).has(key)).toBe(true);
    expect(lockedKeysOf(cart, () => 5, []).has(key)).toBe(false);
    const hint: ShortageHint = { productId: P1, requested: 5, available: 3, others: [] };
    expect(lockedKeysOf(cart, () => 99, [hint]).has(key)).toBe(true);
    expect(lockedKeysOf(cartWithProduct({ quantity: 999 }), () => null, []).size).toBe(0);
    const serviceOnly = addService(EMPTY_CART, {
      id: S1,
      name: 'Massage 90',
      priceVnd: 100_000,
    }).cart;
    expect(lockedKeysOf(serviceOnly, () => 0, []).size).toBe(0);
  });
});

describe('CartPanel remove and empty state', () => {
  it('removes a line, announces it and shows the empty state once the cart is empty', () => {
    const withTwo = addService(cartWithProduct(), {
      id: S1,
      name: 'Massage 90',
      priceVnd: 100_000,
    }).cart;
    const { onChange, onAnnounce } = renderCartPanel(withTwo);
    fireEvent.click(screen.getByRole('button', { name: 'Xóa Kem dưỡng' }));
    expect(onChange).toHaveBeenLastCalledWith([expect.objectContaining({ name: 'Massage 90' })]);
    expect(onAnnounce).toHaveBeenLastCalledWith('Đã xóa Kem dưỡng');
    expect(screen.queryByLabelText('Số lượng Kem dưỡng')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Xóa Massage 90' }));
    expect(onAnnounce).toHaveBeenLastCalledWith('Đã xóa Massage 90');
    expect(screen.getByText('Chưa có món nào. Hãy chọn sản phẩm hoặc dịch vụ.')).toBeTruthy();
  });

  it('shows the empty state for an empty cart', () => {
    renderCartPanel(EMPTY_CART);
    expect(screen.getByRole('heading', { name: 'Giỏ hàng' })).toBeTruthy();
    expect(screen.getByText('Chưa có món nào. Hãy chọn sản phẩm hoặc dịch vụ.')).toBeTruthy();
    expect(screen.queryByText('Tổng cộng')).toBeNull();
  });
});

const checkoutProps = () => ({
  total: 400_000,
  count: 2,
  canPay: true,
  method: 'cash' as const,
  onMethod: vi.fn(),
  blockReason: null as BlockReason | null,
  pending: false,
  onSubmit: vi.fn(),
});

describe('CheckoutBar', () => {
  it('hides the method group and the pay button without customer.payment', () => {
    const props = { ...checkoutProps(), canPay: false };
    renderScreen(<CheckoutBar {...props} />);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('radio')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Tạo đơn + thu tiền' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Tạo đơn' })).toBeTruthy();
    expect(screen.getByText('400.000đ')).toBeTruthy();
  });

  it('shows both buttons and methods with customer.payment and wires the clicks', () => {
    const props = checkoutProps();
    renderScreen(<CheckoutBar {...props} />);
    const group = screen.getByRole('radiogroup', { name: 'Hình thức thu' });
    const cash = within(group).getByRole('radio', { name: 'Tiền mặt' }) as HTMLInputElement;
    expect(cash.checked).toBe(true);
    fireEvent.click(within(group).getByRole('radio', { name: 'Chuyển khoản' }));
    expect(props.onMethod).toHaveBeenCalledWith('transfer');
    fireEvent.click(within(group).getByRole('radio', { name: 'Thẻ' }));
    expect(props.onMethod).toHaveBeenCalledWith('card');

    fireEvent.click(screen.getByRole('button', { name: 'Tạo đơn' }));
    expect(props.onSubmit).toHaveBeenLastCalledWith(false);
    fireEvent.click(screen.getByRole('button', { name: 'Tạo đơn + thu tiền' }));
    expect(props.onSubmit).toHaveBeenLastCalledWith(true);
  });

  it.each([
    ['noCustomer', 'Hãy chọn khách trước.'],
    ['empty', 'Giỏ hàng đang trống.'],
    ['tooMany', 'Một đơn tối đa 20 dòng.'],
    ['price', 'Có dòng chưa có giá hợp lệ.'],
    ['locked', 'Có dòng vượt tồn kho.'],
  ] as const)(
    'block reason %s disables both buttons and links the reason text',
    (reason, message) => {
      const props = { ...checkoutProps(), blockReason: reason };
      renderScreen(<CheckoutBar {...props} />);
      const create = screen.getByRole('button', { name: 'Tạo đơn' }) as HTMLButtonElement;
      const createPay = screen.getByRole('button', {
        name: 'Tạo đơn + thu tiền',
      }) as HTMLButtonElement;
      const text = screen.getByText(message);
      expect(create.disabled).toBe(true);
      expect(createPay.disabled).toBe(true);
      expect(create.getAttribute('aria-describedby')).toBe(text.id);
      expect(createPay.getAttribute('aria-describedby')).toBe(text.id);
      fireEvent.click(create);
      fireEvent.click(createPay);
      expect(props.onSubmit).not.toHaveBeenCalled();
    },
  );

  it('disables both buttons with aria-busy and the submitting label while pending', () => {
    const props = { ...checkoutProps(), pending: true };
    renderScreen(<CheckoutBar {...props} />);
    const buttons = screen.getAllByRole('button', { name: 'Đang tạo đơn…' });
    expect(buttons).toHaveLength(2);
    for (const button of buttons) {
      expect((button as HTMLButtonElement).disabled).toBe(true);
      expect(button.getAttribute('aria-busy')).toBe('true');
      fireEvent.click(button);
    }
    expect(props.onSubmit).not.toHaveBeenCalled();
  });
});

describe('CartPanel voucher line', () => {
  it('shows the terms and the price read-only, without quantity, and can be removed', () => {
    const cart = addVoucher(EMPTY_CART, {
      id: S1,
      name: 'Voucher 1 triệu',
      faceValueVnd: 1_000_000,
      salePriceVnd: 800_000,
      validDays: 90,
    }).cart;
    const { onChange, onAnnounce } = renderCartPanel(cart);
    expect(screen.getByText('Mệnh giá 1.000.000đ · Hạn 90 ngày kể từ lúc mua')).toBeTruthy();
    expect(screen.getAllByText('800.000đ').length).toBeGreaterThan(0);
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Xóa Voucher 1 triệu' }));
    expect(onChange).toHaveBeenCalledWith([]);
    expect(onAnnounce).toHaveBeenCalledWith('Đã xóa Voucher 1 triệu');
  });
});
