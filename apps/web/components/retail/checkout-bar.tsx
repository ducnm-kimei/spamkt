'use client';
// S25-05: checkout bar of the retail sale screen. The payment method and the pay button stay
// hidden without customer.payment; ordering is blocked while a reason is present or a submit runs.
import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { formatVnd } from '@/lib/booking/services';
import type { BlockReason } from '@/lib/retail/sale-view';

export type PaymentMethod = 'cash' | 'transfer' | 'card';

export function CheckoutBar({
  total,
  count,
  canPay,
  method,
  onMethod,
  blockReason,
  pending,
  onSubmit,
}: Readonly<{
  total: number | null;
  count: number;
  canPay: boolean;
  method: PaymentMethod;
  onMethod: (m: PaymentMethod) => void;
  blockReason: BlockReason | null;
  pending: boolean;
  onSubmit: (pay: boolean) => void;
}>) {
  const t = useTranslations('retail.checkout');
  const tCart = useTranslations('retail.cart');
  const reasonId = useId();
  const radioName = useId();
  const disabled = pending || blockReason !== null;

  let blockedText: string | null = null;
  switch (blockReason) {
    case 'noCustomer':
      blockedText = t('blocked.noCustomer');
      break;
    case 'empty':
      blockedText = t('blocked.empty');
      break;
    case 'tooMany':
      blockedText = t('blocked.tooMany');
      break;
    case 'price':
      blockedText = t('blocked.price');
      break;
    case 'locked':
      blockedText = t('blocked.locked');
      break;
    case null:
      break;
  }

  const methods = [
    { value: 'cash' as const, label: t('cash') },
    { value: 'transfer' as const, label: t('transfer') },
    { value: 'card' as const, label: t('card') },
  ];

  const submit = (pay: boolean) => {
    if (disabled) return;
    onSubmit(pay);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2 text-base font-semibold text-ink">
        <span className="flex items-baseline gap-2">
          <span>{tCart('total')}</span>
          <span className="text-sm font-normal text-ink-muted">{tCart('count', { count })}</span>
        </span>
        <span>{total === null ? '—' : formatVnd(total)}</span>
      </div>
      {canPay ? (
        <div role="radiogroup" aria-label={t('method')} className="flex flex-wrap gap-3">
          {methods.map((option) => (
            <label
              key={option.value}
              className="inline-flex min-h-11 min-w-11 cursor-pointer items-center gap-2 text-sm text-ink"
            >
              <input
                type="radio"
                name={radioName}
                value={option.value}
                checked={method === option.value}
                onChange={() => onMethod(option.value)}
                className="size-4 accent-brand"
              />
              {option.label}
            </label>
          ))}
        </div>
      ) : null}
      {blockedText !== null ? (
        <p id={reasonId} role="alert" className="text-sm text-danger">
          {blockedText}
        </p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          variant="outline"
          className="min-h-11 min-w-11"
          disabled={disabled}
          aria-busy={pending}
          aria-describedby={blockedText !== null ? reasonId : undefined}
          onClick={() => submit(false)}
        >
          {pending ? t('submitting') : t('create')}
        </Button>
        {canPay ? (
          <Button
            className="min-h-11 min-w-11"
            disabled={disabled}
            aria-busy={pending}
            aria-describedby={blockedText !== null ? reasonId : undefined}
            onClick={() => submit(true)}
          >
            {pending ? t('submitting') : t('createPay')}
          </Button>
        ) : null}
      </div>
    </div>
  );
}
