'use client';
// S33-05d; invariants 9, 11: return part of an order for balance, never for cash. After an unknown
// result the form stays locked and the very same request is sent again: rebuilding it from the
// refetched counts would lose the Idempotency-Key and could add the balance twice.
import { BILLING_REASON_MAX } from '@spamkt/shared';
import { useId, useRef, useState } from 'react';
import { useTranslations } from 'use-intl';
import { BillingDialog, SelectField } from '@/components/billing/billing-dialog';
import { orderItemName } from '@/components/billing/order-card';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import {
  isBlankQuantity,
  parseReturnQuantity,
  returnableItems,
  returnableQuantity,
  returnBody,
  suggestedReturnVnd,
  type CustomerOrder,
  type OrderReturnBody,
  type ReturnDraft,
} from '@/lib/billing/model';
import { billingErrorKey, parseVnd, useReturnOrder } from '@/lib/billing/mutations';
import { useOrderReturns } from '@/lib/billing/queries';
import { formatVnd } from '@/lib/booking/services';

interface Row extends ReturnDraft {
  /** The user typed the value: changing the quantity keeps it. */
  valueDirty: boolean;
}
const emptyRow = (orderItemId: string): Row => ({
  orderItemId,
  quantity: '',
  value: '',
  handling: '',
  valueDirty: false,
});

export function ReturnOrderDialog({
  customerId,
  order,
  canRestock,
  onClose,
}: Readonly<{
  customerId: string;
  order: CustomerOrder;
  /** A stock permission covers the branch of the order. Display only, the server checks it. */
  canRestock: boolean;
  onClose: () => void;
}>) {
  const t = useTranslations('customers.billing.returnForm');
  const tBilling = useTranslations('customers.billing');
  const tOrder = useTranslations('customers.billing.order');
  const baseId = useId();
  const returns = useOrderReturns(customerId, order.id, true);
  const mutation = useReturnOrder(customerId);
  const sent = useRef<{ orderId: string; body: OrderReturnBody } | null>(null);
  const [rows, setRows] = useState<Record<string, Row>>({});
  const [reason, setReason] = useState('');

  // `billingErrorKey` reads "no error" as unknown too, hence `isError`.
  const uncertain = mutation.isError && billingErrorKey(mutation.error) === 'unknown';
  const locked = mutation.isPending || uncertain;
  // The server counts these over every return, so the first page is enough.
  const returned = returns.data?.pages[0]?.returned;
  const lines = returned
    ? returnableItems(order).map((item) => {
        const row = rows[item.id] ?? emptyRow(item.id);
        const left = returnableQuantity(item, returned);
        // A locked line stays on screen even when the refetched count leaves nothing to return.
        const editable = left > 0 || (locked && !isBlankQuantity(row.quantity));
        return { item, row, left, editable };
      })
    : [];
  const drafts = lines.filter((line) => line.editable).map((line) => line.row);
  const values = drafts
    .filter((row) => !isBlankQuantity(row.quantity))
    .map((row) => parseVnd(row.value));
  const total =
    values.length > 0 && values.every((value) => value !== null)
      ? values.reduce((sum, value) => sum + value, 0)
      : null;
  const noStockId = `${baseId}-stock`;
  const showNoStock =
    !canRestock && lines.some((line) => line.editable && line.item.kind === 'product');

  const update = (row: Row, patch: Partial<Row>) =>
    setRows((all) => ({ ...all, [row.orderItemId]: { ...row, ...patch } }));

  return (
    <BillingDialog
      title={t('title')}
      submitLabel={uncertain ? t('resend') : t('submit')}
      savedTitle={t('saved')}
      invalidText={t('invalid')}
      disabled={(!returned || returns.isError) && !locked}
      mutation={mutation}
      onClose={onClose}
      errorText={(error) => {
        const key = billingErrorKey(error);
        return key === 'unknown' ? t('retryHint') : tBilling(`errors.${key}`);
      }}
      buildBody={() => {
        if (uncertain) return sent.current;
        const body = returned ? returnBody(order, returned, drafts, reason) : null;
        if (body === null) return null;
        sent.current = { orderId: order.id, body };
        return sent.current;
      }}
    >
      {returns.isError ? (
        <Notice tone="danger" live>
          <p>{tBilling('returns.loadError')}</p>
          <Button variant="outline" className="mt-2" onClick={() => void returns.refetch()}>
            {tBilling('returns.retry')}
          </Button>
        </Notice>
      ) : null}
      {returns.isPending ? (
        <div role="status">
          <span className="sr-only">{tBilling('returns.loading')}</span>
          <Skeleton className="h-24" />
        </div>
      ) : null}
      <fieldset disabled={locked} className="flex min-w-0 flex-col gap-4">
        {showNoStock ? (
          <p id={noStockId} className="text-sm text-ink-muted">
            {t('noStockPermission')}
          </p>
        ) : null}
        {lines.map(({ item, row, left, editable }) => {
          const fieldId = `${baseId}-${item.id}`;
          const quantity = parseReturnQuantity(row.quantity, left);
          return (
            <fieldset
              key={item.id}
              className="flex min-w-0 flex-col gap-2 border-b border-line pb-3"
            >
              <legend className="mb-1 font-medium break-words">
                {orderItemName(item, tOrder)}
              </legend>
              <p id={`${fieldId}-counts`} className="text-sm text-ink-muted">
                {t('counts', { quantity: item.quantity, returned: item.quantity - left, left })}
              </p>
              {left === 0 ? <p className="text-sm">{t('allReturned')}</p> : null}
              {editable ? (
                <>
                  <label htmlFor={`${fieldId}-quantity`} className="-mb-1 text-sm font-medium">
                    {t('quantity')}
                  </label>
                  <Input
                    id={`${fieldId}-quantity`}
                    inputMode="numeric"
                    aria-describedby={`${fieldId}-counts`}
                    value={row.quantity}
                    onChange={(e) => {
                      const next = parseReturnQuantity(e.target.value, left);
                      const suggested = next === null ? '' : String(suggestedReturnVnd(item, next));
                      update(row, {
                        quantity: e.target.value,
                        value: row.valueDirty ? row.value : suggested,
                      });
                    }}
                  />
                  <label htmlFor={`${fieldId}-value`} className="-mb-1 text-sm font-medium">
                    {t('value')}
                  </label>
                  <Input
                    id={`${fieldId}-value`}
                    inputMode="numeric"
                    aria-describedby={quantity === null ? undefined : `${fieldId}-suggested`}
                    value={row.value}
                    onChange={(e) => update(row, { value: e.target.value, valueDirty: true })}
                  />
                  {quantity === null ? null : (
                    <p id={`${fieldId}-suggested`} className="text-sm text-ink-muted">
                      {t('suggested', { amount: formatVnd(suggestedReturnVnd(item, quantity)) })}
                    </p>
                  )}
                  {item.kind === 'product' ? (
                    <SelectField
                      label={t('handling')}
                      value={row.handling}
                      aria-describedby={showNoStock ? noStockId : undefined}
                      onChange={(e) =>
                        update(row, { handling: e.target.value as ReturnDraft['handling'] })
                      }
                    >
                      <option value="">{t('pickHandling')}</option>
                      {canRestock ? (
                        <option value="restock">{tBilling('returns.handling.restock')}</option>
                      ) : null}
                      <option value="discard">{tBilling('returns.handling.discard')}</option>
                    </SelectField>
                  ) : null}
                </>
              ) : null}
            </fieldset>
          );
        })}
        <div className="flex min-w-0 flex-col gap-1">
          <label htmlFor={`${baseId}-reason`} className="text-sm font-medium">
            {tBilling('reason.label')}
          </label>
          <textarea
            id={`${baseId}-reason`}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            rows={3}
            maxLength={BILLING_REASON_MAX}
            required
            className="w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand disabled:cursor-not-allowed disabled:opacity-50 pointer-fine:text-sm"
          />
        </div>
      </fieldset>
      <Notice tone="warning">
        <p>{t('noCash')}</p>
        <p>{t('noUndo')}</p>
      </Notice>
      <p aria-live="polite" className="text-right font-semibold">
        {total === null ? null : t('total', { amount: formatVnd(total) })}
      </p>
    </BillingDialog>
  );
}
