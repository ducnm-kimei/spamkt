// @vitest-environment jsdom
// S32-04: a voucher order line shows its frozen name (or the "Voucher" label), never the "Dịch vụ"
// fallback of a service line, against a scripted API.
import { cleanup, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BillingTab } from '../components/billing/billing-tab';
import { json, mockApi, ownerMe, renderScreen, uid } from './helpers/api-harness';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const ID = uid(70);
const ORDER = uid(20);
interface Over {
  line?: Record<string, unknown>;
  order?: Record<string, unknown>;
  paidVnd?: number;
}
const voucherLine = (voucherName: string | null) => ({
  id: uid(30),
  kind: 'voucher',
  serviceId: null,
  serviceName: null,
  customerPackageId: null,
  packageTitle: null,
  productId: null,
  productName: null,
  voucherId: uid(32),
  voucherName,
  faceValueVnd: 10_000_000,
  validDays: 90,
  unitPriceVnd: 7_000_000,
  quantity: 1,
});
const order = (voucherName: string | null, over: Over = {}) => ({
  id: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  status: 'active',
  cancelReason: null,
  version: 1,
  createdBy: uid(1),
  createdByName: null,
  createdAt: '2026-12-27T17:00:00.000Z',
  totalVnd: 7_000_000,
  items: [{ ...voucherLine(voucherName), ...over.line }],
  ...over.order,
});

const payment = (amountVnd: number) => ({
  id: uid(40),
  orderId: ORDER,
  branchId: uid(2),
  branchName: 'Cơ sở Q1',
  amountVnd,
  method: 'cash',
  kind: 'payment',
  reversesPaymentId: null,
  reason: null,
  actorUserId: uid(1),
  actorName: 'Lan',
  createdAt: '2026-12-28T03:00:00.000Z',
  reversed: false,
});

function setup(voucherName: string | null, over: Over = {}) {
  mockApi((c) => {
    if (c.path === '/me') return json(ownerMe);
    if (c.path === `/customers/${ID}/billing`)
      return json({
        orderedVnd: 7_000_000,
        collectedVnd: 0,
        debtVnd: 7_000_000,
        creditVnd: 0,
        creditAvailableVnd: 0,
      });
    if (c.path === `/customers/${ID}/orders`)
      return json({ items: [order(voucherName, over)], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`)
      return json({ items: over.paidVnd ? [payment(over.paidVnd)] : [], nextCursor: null });
    return undefined;
  });
  renderScreen(<BillingTab customerId={ID} customerName="Chị Hà" />);
}

describe('voucher order line', () => {
  it('shows the snapshot name, the sale price and a Voucher badge', async () => {
    setup('Voucher 7 triệu');
    const card = within(await screen.findByRole('group', { name: /^Đơn #/ }));
    expect(card.getByText('Voucher 7 triệu')).toBeTruthy();
    expect(card.getByText('Voucher')).toBeTruthy();
    expect(card.getAllByText('7.000.000đ').length).toBeGreaterThan(0);
    expect(card.queryByText('Dịch vụ')).toBeNull();
  });

  it('falls back to the Voucher label, not the service label, when the name is missing', async () => {
    setup(null);
    const card = within(await screen.findByRole('group', { name: /^Đơn #/ }));
    expect(card.getAllByText('Voucher').length).toBeGreaterThan(0);
    expect(card.queryByText('Dịch vụ')).toBeNull();
  });
});

// S32-06b: the line's snapshot terms and the "not granted until paid in full" note.
describe('voucher order terms', () => {
  const WAITING = 'Chờ thu đủ để cộng số dư';
  const card = async () => within(await screen.findByRole('group', { name: /^Đơn #/ }));
  const loaded = async () => {
    const found = await card();
    await found.findByText(/^Đã thanh toán [0-9]|^Đã thu /);
    return found;
  };

  it('shows the face value and the validity, and waits for the full payment', async () => {
    setup('Voucher 7 triệu', { paidVnd: 1_000_000 });
    const found = await loaded();
    expect(found.getByText('Mệnh giá 10.000.000đ · Hạn 90 ngày kể từ lúc mua')).toBeTruthy();
    expect(found.getByText(WAITING)).toBeTruthy();
  });

  it('says when the voucher never expires', async () => {
    setup('Voucher 7 triệu', { line: { validDays: null } });
    expect((await card()).getByText('Mệnh giá 10.000.000đ · Không hạn')).toBeTruthy();
  });

  it('has no waiting note once paid in full', async () => {
    setup('Voucher 7 triệu', { paidVnd: 7_000_000 });
    expect((await loaded()).queryByText(WAITING)).toBeNull();
  });

  it('has no waiting note on a cancelled order', async () => {
    setup('Voucher 7 triệu', { order: { status: 'cancelled', cancelReason: 'Nhầm' } });
    expect((await loaded()).queryByText(WAITING)).toBeNull();
  });
});
