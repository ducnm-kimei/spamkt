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
const order = (voucherName: string | null) => ({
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
  items: [voucherLine(voucherName)],
});

function setup(voucherName: string | null) {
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
      return json({ items: [order(voucherName)], nextCursor: null });
    if (c.path === `/customers/${ID}/payments`) return json({ items: [], nextCursor: null });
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
