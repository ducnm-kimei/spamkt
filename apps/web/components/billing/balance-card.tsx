'use client';
// S32-03b: the customer's spendable balance, split into cash left over (paid more than orders)
// and grants (voucher/gift balance, may expire). Display only; the server decides every spend.
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import {
  billingTotals,
  grantDay,
  type BillingGrant,
  type BillingSummaryInput,
} from '@/lib/billing/model';
import { formatVnd } from '@/lib/booking/services';

function GrantItem({ grant }: Readonly<{ grant: BillingGrant }>) {
  const t = useTranslations('customers.billing.balance');
  // The API flag is the only source of "expired": it does not say expired vs closed.
  const status = !grant.open ? t('closed') : grant.remainingVnd <= 0 ? t('spent') : null;
  return (
    <li className="flex flex-col gap-0.5 rounded-control border border-line px-3 py-2 text-sm">
      <span className="font-medium break-words">{grant.voucherName ?? t('grantItem')}</span>
      <span>
        {t('remaining', {
          remaining: formatVnd(grant.remainingVnd),
          amount: formatVnd(grant.amountVnd),
        })}
      </span>
      <span className="text-ink-muted">
        {grant.expiresOn === null
          ? t('noExpiry')
          : t('expires', { date: grantDay(grant.expiresOn) })}
      </span>
      {status ? <span className="text-ink-muted">{status}</span> : null}
    </li>
  );
}

export function BalanceCard({ summary }: Readonly<{ summary: BillingSummaryInput }>) {
  const t = useTranslations('customers.billing.balance');
  const [open, setOpen] = useState(false);
  const regionId = useId();
  const totals = billingTotals(summary);
  const grants = summary.grants ?? [];
  if (totals.availableCreditVnd <= 0 && grants.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-semibold">
          {t('title', { amount: formatVnd(totals.availableCreditVnd) })}
        </p>
        <Button
          variant="ghost"
          size="sm"
          aria-expanded={open}
          aria-controls={regionId}
          onClick={() => setOpen((value) => !value)}
        >
          {t('detail')}
        </Button>
      </div>
      <div id={regionId} hidden={!open} className="flex flex-col gap-2">
        {open ? (
          <>
            <dl className="grid grid-cols-2 gap-3 text-sm">
              <div>
                <dt className="text-xs text-ink-muted">{t('cash')}</dt>
                <dd className="font-semibold">{formatVnd(totals.cashCreditVnd)}</dd>
              </div>
              <div>
                <dt className="text-xs text-ink-muted">{t('grant')}</dt>
                <dd className="font-semibold">{formatVnd(totals.grantCreditVnd)}</dd>
              </div>
            </dl>
            {grants.length > 0 ? (
              <ul className="flex flex-col gap-2">
                {grants.map((grant) => (
                  <GrantItem key={grant.id} grant={grant} />
                ))}
              </ul>
            ) : null}
          </>
        ) : null}
      </div>
    </div>
  );
}
