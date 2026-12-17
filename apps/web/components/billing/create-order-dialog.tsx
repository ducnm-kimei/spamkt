'use client';
// S20-01c; US S19/S20: a new order of 1–20 service lines. The price is a snapshot at sale time:
// prefilled from the catalog, editable, 0 allowed. Package lines are not offered here.
import { MAX_UNIT_PRICE_VND, ORDER_ITEMS_MAX } from '@spamkt/shared';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  BillingDialog,
  BranchField,
  SelectField,
  useBranchChoice,
} from '@/components/billing/billing-dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { parseVnd, useCreateOrder, useServiceOptions } from '@/lib/billing/mutations';
import { formatVnd } from '@/lib/booking/services';

interface Row {
  key: number;
  serviceId: string;
  price: string;
}

const priceOf = (row: Row) => {
  const price = parseVnd(row.price);
  return price !== null && price <= MAX_UNIT_PRICE_VND ? price : null;
};

export function CreateOrderDialog({
  customerId,
  customerName,
  onClose,
}: Readonly<{ customerId: string; customerName: string; onClose: () => void }>) {
  const t = useTranslations('customers.billing.form');
  const services = useServiceOptions();
  const branch = useBranchChoice();
  const nextKey = useRef(1);
  const priceId = useId();
  const [rows, setRows] = useState<Row[]>([{ key: 0, serviceId: '', price: '' }]);

  const update = (key: number, patch: Partial<Row>) =>
    setRows((all) => all.map((row) => (row.key === key ? { ...row, ...patch } : row)));
  const addRow = () => {
    const key = nextKey.current++;
    setRows((all) => [...all, { key, serviceId: '', price: '' }]);
  };
  const pick = (key: number, serviceId: string) => {
    const price = services.data?.find((s) => s.id === serviceId)?.priceVnd;
    update(key, { serviceId, price: price == null ? '' : String(price) });
  };
  const prices = rows.map(priceOf);
  const total = prices.every((p) => p !== null) ? prices.reduce((sum, p) => sum + p, 0) : null;

  return (
    <BillingDialog
      title={t('order.title')}
      description={t('order.customer', { name: customerName })}
      submitLabel={t('order.submit')}
      savedTitle={t('order.saved')}
      invalidText={t('order.invalid')}
      disabled={!branch.branchId || !services.data}
      mutation={useCreateOrder(customerId)}
      onClose={onClose}
      buildBody={() => {
        const items = rows.flatMap((row) => {
          const unitPriceVnd = priceOf(row);
          return row.serviceId && unitPriceVnd !== null
            ? [{ kind: 'service' as const, serviceId: row.serviceId, unitPriceVnd }]
            : [];
        });
        return branch.branchId && items.length === rows.length
          ? { branchId: branch.branchId, items }
          : null;
      }}
    >
      <BranchField choice={branch} />
      {services.isError ? (
        <Notice tone="danger" live>
          {t('order.catalogError')}
        </Notice>
      ) : null}
      <ul className="flex flex-col gap-3">
        {rows.map((row, index) => (
          <li key={row.key} className="flex flex-col gap-2 border-b border-line pb-3">
            <SelectField
              label={t('order.service', { no: index + 1 })}
              value={row.serviceId}
              onChange={(e) => pick(row.key, e.target.value)}
            >
              <option value="">{t('order.pickService')}</option>
              {services.data?.map((service) => (
                <option key={service.id} value={service.id}>
                  {service.name}
                </option>
              ))}
            </SelectField>
            <label htmlFor={`${priceId}-${row.key}`} className="-mb-1 text-sm font-medium">
              {t('order.price', { no: index + 1 })}
            </label>
            <div className="flex items-center gap-2">
              <Input
                id={`${priceId}-${row.key}`}
                inputMode="numeric"
                value={row.price}
                onChange={(e) => update(row.key, { price: e.target.value })}
              />
              {rows.length > 1 ? (
                <Button
                  variant="ghost"
                  aria-label={t('order.removeLine', { no: index + 1 })}
                  onClick={() => setRows((all) => all.filter((r) => r.key !== row.key))}
                >
                  {t('order.remove')}
                </Button>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
      {rows.length < ORDER_ITEMS_MAX ? (
        <Button variant="outline" onClick={addRow}>
          {t('order.addLine')}
        </Button>
      ) : null}
      {total !== null ? (
        <p className="text-right font-semibold">{t('order.total', { amount: formatVnd(total) })}</p>
      ) : null}
    </BillingDialog>
  );
}
