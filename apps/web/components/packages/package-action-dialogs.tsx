'use client';
// S13-02c; invariants 2, 8: cancel a package, use one session, reverse one usage. A reason is
// always required; the server decides (nothing is simulated) and the tab is refetched after.
import type { UseMutationResult } from '@tanstack/react-query';
import { BILLING_REASON_MAX } from '@spamkt/shared';
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { BillingDialog, SelectField } from '@/components/billing/billing-dialog';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { billingDate } from '@/lib/billing/model';
import { reversibleUsages, type CustomerPackage } from '@/lib/packages/model';
import {
  packageErrorKey,
  useCancelPackage,
  useReverseUsage,
  useUsePackageSession,
} from '@/lib/packages/mutations';
import { usePackageUsages } from '@/lib/packages/queries';

export interface DialogProps {
  customerId: string;
  pkg: CustomerPackage;
  onClose: () => void;
}

export function ReasonBase<TBody>({
  title,
  confirmLabel,
  savedTitle,
  disabled,
  mutation,
  buildBody,
  onClose,
  children,
}: Readonly<{
  title: string;
  confirmLabel: string;
  savedTitle: string;
  disabled: boolean;
  mutation: UseMutationResult<unknown, Error, TBody>;
  /** Gets the trimmed, non-empty reason; null when the pick is missing. */
  buildBody: (reason: string) => TBody | null;
  onClose: () => void;
  children?: ReactNode;
}>) {
  const t = useTranslations('customers.packages');
  const fieldId = useId();
  const [reason, setReason] = useState('');
  return (
    <BillingDialog
      title={title}
      submitLabel={confirmLabel}
      savedTitle={savedTitle}
      invalidText={t('reason.invalid')}
      disabled={disabled}
      mutation={mutation}
      errorText={(e) => t(`errors.${packageErrorKey(e)}`)}
      onClose={onClose}
      buildBody={() => (reason.trim() ? buildBody(reason.trim()) : null)}
    >
      {children}
      <div className="flex min-w-0 flex-col gap-1">
        <label htmlFor={fieldId} className="text-sm font-medium">
          {t('reason.label')}
        </label>
        <textarea
          id={fieldId}
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          maxLength={BILLING_REASON_MAX}
          required
          className="w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand pointer-fine:text-sm"
        />
      </div>
    </BillingDialog>
  );
}

export function CancelPackageDialog({ customerId, pkg, onClose }: Readonly<DialogProps>) {
  const t = useTranslations('customers.packages.cancel');
  return (
    <ReasonBase
      title={t('title')}
      confirmLabel={t('confirm')}
      savedTitle={t('saved')}
      disabled={false}
      mutation={useCancelPackage(customerId)}
      buildBody={(reason) => ({ packageId: pkg.id, reason, version: pkg.version })}
      onClose={onClose}
    >
      <Notice tone="info">{t('orderWarning')}</Notice>
    </ReasonBase>
  );
}

export function UseSessionDialog({ customerId, pkg, onClose }: Readonly<DialogProps>) {
  const t = useTranslations('customers.packages.use');
  // A null `remaining` is a line of a time package: always usable.
  const lines = pkg.items.filter((item) => item.remaining === null || item.remaining > 0);
  const [picked, setPicked] = useState('');
  const itemId = lines.some((line) => line.id === picked) ? picked : (lines[0]?.id ?? '');
  return (
    <ReasonBase
      title={t('title')}
      confirmLabel={t('confirm')}
      savedTitle={t('saved')}
      disabled={lines.length === 0}
      mutation={useUsePackageSession(customerId)}
      buildBody={(reason) => (itemId ? { packageId: pkg.id, itemId, reason } : null)}
      onClose={onClose}
    >
      <SelectField label={t('line')} value={itemId} onChange={(e) => setPicked(e.target.value)}>
        {lines.map((line) => (
          <option key={line.id} value={line.id}>
            {line.remaining === null
              ? t('lineOptionUnlimited', { service: line.serviceName })
              : t('lineOption', { service: line.serviceName, remaining: line.remaining })}
          </option>
        ))}
      </SelectField>
    </ReasonBase>
  );
}

export function ReverseSessionDialog({ customerId, pkg, onClose }: Readonly<DialogProps>) {
  const t = useTranslations('customers.packages.reverse');
  const tUsages = useTranslations('customers.packages.usages');
  const name = useId();
  const usages = usePackageUsages(customerId, pkg.id, true);
  const [usageId, setUsageId] = useState('');
  const rows = reversibleUsages(usages.data?.pages.flatMap((page) => page.items) ?? []);
  const pick = rows.some((row) => row.id === usageId) ? usageId : '';

  let body: ReactNode;
  if (usages.isError) {
    body = (
      <Notice tone="danger" live>
        <p>{tUsages('loadError')}</p>
        <Button variant="outline" className="mt-2" onClick={() => void usages.refetch()}>
          {tUsages('toggle')}
        </Button>
      </Notice>
    );
  } else if (!usages.data) {
    body = (
      <div role="status">
        <span className="sr-only">{tUsages('loading')}</span>
        <Skeleton className="h-16" />
      </div>
    );
  } else {
    body = (
      <>
        {rows.length === 0 ? <p className="text-sm text-ink-muted">{t('none')}</p> : null}
        {rows.length > 0 ? (
          <fieldset className="flex min-w-0 flex-col gap-2">
            <legend className="text-sm font-medium">{t('pick')}</legend>
            {rows.map((row) => (
              <label key={row.id} className="flex items-start gap-2 text-sm">
                <input
                  type="radio"
                  name={name}
                  value={row.id}
                  checked={pick === row.id}
                  onChange={() => setUsageId(row.id)}
                  className="mt-1"
                />
                <span className="min-w-0">
                  {t('row', {
                    date: billingDate(row.createdAt),
                    kind: tUsages(`kind.${row.kind}`),
                    service: row.serviceName,
                  })}
                  {row.reason ? (
                    <span className="block text-ink-muted">
                      {tUsages('reason', { reason: row.reason })}
                    </span>
                  ) : null}
                </span>
              </label>
            ))}
          </fieldset>
        ) : null}
        {usages.hasNextPage ? (
          <Button
            variant="outline"
            aria-disabled={usages.isFetchingNextPage}
            onClick={() => {
              if (!usages.isFetchingNextPage) void usages.fetchNextPage();
            }}
          >
            {tUsages('more')}
          </Button>
        ) : null}
      </>
    );
  }

  return (
    <ReasonBase
      title={t('title')}
      confirmLabel={t('confirm')}
      savedTitle={t('saved')}
      disabled={!usages.data}
      mutation={useReverseUsage(customerId)}
      buildBody={(reason) => (pick ? { packageId: pkg.id, usageId: pick, reason } : null)}
      onClose={onClose}
    >
      {body}
    </ReasonBase>
  );
}
