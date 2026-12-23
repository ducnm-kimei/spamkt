'use client';
// S32-06b; invariant 11: an order of 1–20 voucher lines. The price is the catalogue sale price (no
// price field) and the balance is granted by the server only once the order is paid in full.
import { ORDER_ITEMS_MAX, type VoucherOption } from '@spamkt/shared';
import { useEffect, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import {
  BillingDialog,
  BranchField,
  SelectField,
  useBranchChoice,
} from '@/components/billing/billing-dialog';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { ApiError } from '@/lib/api/client';
import { useCreateOrder } from '@/lib/billing/mutations';
import { formatVnd } from '@/lib/booking/services';
import { useVoucherOptions } from '@/lib/vouchers/queries';

interface Row {
  key: number;
  voucherId: string;
}

/** The catalogue moved under the dialog: read it again. */
const STALE_CODES = new Set(['ORDER_VOUCHER_PRICE_CHANGED', 'ORDER_VOUCHER_UNAVAILABLE']);

export function SellVoucherDialog({
  customerId,
  customerName,
  onClose,
}: Readonly<{ customerId: string; customerName: string; onClose: () => void }>) {
  const t = useTranslations('customers.billing.form');
  const options = useVoucherOptions(true);
  const branch = useBranchChoice();
  const create = useCreateOrder(customerId);
  const nextKey = useRef(1);
  const [rows, setRows] = useState<Row[]>([{ key: 0, voucherId: '' }]);
  const vouchers = options.data ?? [];
  // A voucher no longer on sale reads as unpicked: the line shows no choice and is not sent.
  const picked = rows.map((row) => vouchers.find((voucher) => voucher.id === row.voucherId));
  const chosen = picked.filter((voucher) => voucher !== undefined);
  const complete = chosen.length === rows.length;
  const total = complete ? chosen.reduce((sum, v) => sum + v.salePriceVnd, 0) : null;

  const { refetch } = options;
  useEffect(() => {
    if (!(create.error instanceof ApiError) || !STALE_CODES.has(create.error.code)) return;
    void refetch();
  }, [create.error, refetch]);

  return (
    <BillingDialog
      title={t('voucher.title')}
      description={t('order.customer', { name: customerName })}
      submitLabel={t('voucher.submit')}
      savedTitle={t('order.saved')}
      invalidText={t('voucher.invalid')}
      disabled={!branch.branchId || options.isError || vouchers.length === 0}
      mutation={create}
      onClose={onClose}
      buildBody={() =>
        branch.branchId && complete
          ? {
              branchId: branch.branchId,
              items: chosen.map((voucher) => ({
                kind: 'voucher' as const,
                voucherId: voucher.id,
                unitPriceVnd: voucher.salePriceVnd,
              })),
            }
          : null
      }
    >
      <BranchField choice={branch} />
      {options.isError ? (
        <Notice tone="danger" live>
          {t('voucher.loadError')}
        </Notice>
      ) : null}
      {options.isPending ? <Notice tone="info">{t('voucher.loading')}</Notice> : null}
      {options.data && vouchers.length === 0 ? (
        <Notice tone="info">{t('voucher.empty')}</Notice>
      ) : null}
      <ul className="flex flex-col gap-3">
        {rows.map((row, index) => {
          const voucher = picked[index];
          return (
            <li key={row.key} className="flex flex-col gap-2 border-b border-line pb-3">
              <SelectField
                label={t('voucher.line', { no: index + 1 })}
                value={voucher ? row.voucherId : ''}
                onChange={(event) => {
                  const voucherId = event.target.value;
                  setRows((all) => all.map((r) => (r.key === row.key ? { ...r, voucherId } : r)));
                }}
              >
                <option value="">{t('voucher.pick')}</option>
                {vouchers.map((option) => (
                  <option key={option.id} value={option.id}>
                    {option.name}
                  </option>
                ))}
              </SelectField>
              {voucher ? <Terms voucher={voucher} /> : null}
              {rows.length > 1 ? (
                <Button
                  variant="ghost"
                  className="self-start"
                  aria-label={t('order.removeLine', { no: index + 1 })}
                  onClick={() => setRows((all) => all.filter((r) => r.key !== row.key))}
                >
                  {t('order.remove')}
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      {rows.length < ORDER_ITEMS_MAX ? (
        <Button
          variant="outline"
          className="self-start"
          onClick={() => {
            const key = nextKey.current++;
            setRows((all) => [...all, { key, voucherId: '' }]);
          }}
        >
          {t('order.addLine')}
        </Button>
      ) : null}
      <Notice tone="info">{t('voucher.grantNotice')}</Notice>
      {total !== null ? (
        <p className="text-right font-semibold">{t('order.total', { amount: formatVnd(total) })}</p>
      ) : null}
    </BillingDialog>
  );
}

function Terms({ voucher }: Readonly<{ voucher: VoucherOption }>) {
  const t = useTranslations('customers.billing.voucherTerms');
  return (
    <div className="flex flex-col text-sm text-ink-muted">
      <span>{t('faceValue', { amount: formatVnd(voucher.faceValueVnd) })}</span>
      <span>{t('salePrice', { amount: formatVnd(voucher.salePriceVnd) })}</span>
      <span>
        {voucher.validDays === null ? t('noExpiry') : t('validDays', { days: voucher.validDays })}
      </span>
    </div>
  );
}
