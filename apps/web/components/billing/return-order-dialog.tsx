'use client';
// S33-05d; invariants 9, 11: return part of an order for balance, never for cash. While
// the result of a return is unknown, the form (also a newly opened one) is locked, shows the stored
// request and sends exactly that again: a rebuilt one could add the balance twice.
import { BILLING_REASON_MAX } from '@spamkt/shared';
import { useId, useState } from 'react';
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
  type ReturnDraft,
} from '@/lib/billing/model';
import {
  billingErrorKey,
  parseVnd,
  provesNotSaved,
  useReturnOrder,
  type PendingReturn,
} from '@/lib/billing/mutations';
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
const sentRows = (body: PendingReturn['body']): Record<string, Row> =>
  Object.fromEntries(
    body.lines.map((line) => [
      line.orderItemId,
      {
        orderItemId: line.orderItemId,
        quantity: String(line.quantity),
        value: String(line.valueVnd),
        handling: line.handling ?? '',
        valueDirty: true,
      },
    ]),
  );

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
  const { mutation, pending } = useReturnOrder(customerId, order.id);
  const [typedRows, setRows] = useState<Record<string, Row>>({});
  const [typedReason, setReason] = useState('');

  const uncertain = pending !== null && !mutation.isPending;
  const locked = pending !== null || mutation.isPending;
  const rows = pending ? sentRows(pending.body) : typedRows;
  const reason = pending ? pending.body.reason : typedReason;
  // The server counts these over every return, so the first page is enough.
  const returned = returns.data?.pages[0]?.returned;
  // A locked form shows what was sent, with or without the counts.
  const lines =
    returned || locked
      ? returnableItems(order).map((item) => {
          const row = rows[item.id] ?? emptyRow(item.id);
          const left = returnableQuantity(item, returned ?? []);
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
      disabled={!locked && (!returned || returns.isError || drafts.length === 0)}
      mutation={mutation}
      onClose={onClose}
      errorText={(error) => {
        const key = billingErrorKey(error);
        // Empty while the result is unknown: the retry hint below says it all.
        return provesNotSaved(error) || key === 'forbidden' ? tBilling(`errors.${key}`) : '';
      }}
      buildBody={() => {
        if (pending) {
          // A refusal of this resend opens the form up with what was sent.
          setRows(rows);
          setReason(reason);
          return pending;
        }
        const body = returned ? returnBody(order, returned, drafts, reason) : null;
        return body && { key: crypto.randomUUID(), body };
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
              {returned ? (
                <p id={`${fieldId}-counts`} className="text-sm text-ink-muted">
                  {t('counts', { quantity: item.quantity, returned: item.quantity - left, left })}
                </p>
              ) : null}
              {left === 0 ? <p className="text-sm">{t('allReturned')}</p> : null}
              {editable ? (
                <>
                  <label htmlFor={`${fieldId}-quantity`} className="-mb-1 text-sm font-medium">
                    {t('quantity')}
                  </label>
                  <Input
                    id={`${fieldId}-quantity`}
                    inputMode="numeric"
                    aria-describedby={returned ? `${fieldId}-counts` : undefined}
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
                      {canRestock || row.handling === 'restock' ? (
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
      {uncertain ? (
        <Notice tone="danger" live>
          <p>{t('retryHint')}</p>
        </Notice>
      ) : null}
    </BillingDialog>
  );
}
