'use client';
// S13-02a: one customer package, read only. Usage history loads when the accordion opens.
import { useId, useState, type ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { daysUntilExpiry, isExpiringSoon } from '@spamkt/shared';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';
import { todayInVietnam } from '@/lib/appointments/model';
import { billingDate } from '@/lib/billing/model';
import { formatVnd } from '@/lib/booking/services';
import { packageDay, progressPercent, type CustomerPackage } from '@/lib/packages/model';
import { usePackageUsages } from '@/lib/packages/queries';

function UsageHistory({
  customerId,
  packageId,
  open,
  panelId,
}: Readonly<{ customerId: string; packageId: string; open: boolean; panelId: string }>) {
  const t = useTranslations('customers.packages.usages');
  const tRoot = useTranslations('customers.packages');
  const usages = usePackageUsages(customerId, packageId, open);
  const rows = usages.data?.pages.flatMap((page) => page.items) ?? [];
  let body: ReactNode;
  if (usages.isError) {
    body = (
      <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        <span>{t('loadError')}</span>
        <Button variant="outline" onClick={() => void usages.refetch()}>
          {tRoot('retry')}
        </Button>
      </div>
    );
  } else if (!usages.data) {
    body = (
      <div role="status">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-12" />
      </div>
    );
  } else if (rows.length === 0) {
    body = <p className="text-sm text-ink-muted">{t('empty')}</p>;
  } else {
    body = (
      <ul className="flex flex-col gap-2 text-sm">
        {rows.map((row) => (
          <li key={row.id} className="flex flex-col gap-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <span>{billingDate(row.createdAt)}</span>
              <Badge
                tone={
                  row.kind === 'manual_reversal' || row.kind === 'conversion_reversal'
                    ? 'warning'
                    : 'neutral'
                }
              >
                {t(`kind.${row.kind}`)}
              </Badge>
              <span className="break-words">{row.serviceName}</span>
              {row.actorName ? <span className="text-ink-muted">{row.actorName}</span> : null}
              {row.reversed ? <Badge>{t('reversed')}</Badge> : null}
              {row.kind === 'expiry' && row.sessions !== null && row.sessions > 0 ? (
                <span>{t('forfeited', { count: row.sessions })}</span>
              ) : null}
              {row.kind === 'conversion' && row.sessions !== null ? (
                <span>{t('converted', { count: row.sessions })}</span>
              ) : null}
              {row.kind === 'conversion' && row.balanceVnd !== null ? (
                <span>{t('balance', { amount: formatVnd(row.balanceVnd) })}</span>
              ) : null}
              {row.kind === 'conversion_reversal' && row.sessions !== null ? (
                <span>{t('conversionReturned', { count: row.sessions })}</span>
              ) : null}
            </div>
            {row.reason ? (
              <p className="break-words text-ink-muted">{t('reason', { reason: row.reason })}</p>
            ) : null}
          </li>
        ))}
      </ul>
    );
  }
  return (
    <div id={panelId} hidden={!open} className="flex flex-col gap-2">
      {open ? body : null}
      {open && usages.hasNextPage ? (
        <Button
          variant="outline"
          className="self-start"
          aria-disabled={usages.isFetchingNextPage}
          onClick={() => void usages.fetchNextPage()}
        >
          {t('more')}
        </Button>
      ) : null}
    </div>
  );
}

export function PackageCard({
  customerId,
  pkg,
  actions,
}: Readonly<{
  customerId: string;
  pkg: CustomerPackage;
  /** Filled by later phases; none here (read only). */
  actions?: (titleId: string) => ReactNode;
}>) {
  const t = useTranslations('customers.packages');
  const titleId = useId();
  const panelId = useId();
  const [open, setOpen] = useState(false);
  const live = pkg.displayStatus === 'active' || pkg.displayStatus === 'near_empty';
  const created = billingDate(pkg.createdAt);
  const today = todayInVietnam();
  const days = live && pkg.expiresOn ? daysUntilExpiry(pkg.expiresOn, today) : null;
  let expiry = t('noExpiry');
  if (pkg.expiresOn) {
    const date = packageDay(pkg.expiresOn);
    if (days !== null && days > 0) expiry = t('expiresIn', { date, days });
    else if (days === 0) expiry = t('expiresToday', { date });
    else expiry = t('expires', { date });
  }
  return (
    <Card>
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-2">
        <CardTitle as="h3" id={titleId} className="text-base break-words">
          {pkg.title}
        </CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={live ? 'success' : 'neutral'}>{t(`status.${pkg.displayStatus}`)}</Badge>
          {pkg.displayStatus === 'near_empty' ? (
            <Badge tone="warning">{t('nearEmpty')}</Badge>
          ) : null}
          {isExpiringSoon(pkg, today) ? <Badge tone="warning">{t('expiringSoon')}</Badge> : null}
        </div>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <ul className="flex flex-col gap-1">
          {pkg.items.map((item) => (
            <li key={item.id} className="break-words">
              {item.sessionsIncluded === null
                ? t('lineUnlimited', { service: item.serviceName, used: item.used })
                : t('line', {
                    service: item.serviceName,
                    used: item.used,
                    total: item.sessionsIncluded,
                  })}
            </li>
          ))}
        </ul>
        {pkg.totalSessions === null || pkg.remainingSessions === null ? (
          <p className="font-semibold">{t('summaryUnlimited', { used: pkg.usedSessions })}</p>
        ) : (
          <>
            <p className="font-semibold">
              {t('summary', { remaining: pkg.remainingSessions, total: pkg.totalSessions })}
            </p>
            <div
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={pkg.totalSessions}
              aria-valuenow={pkg.usedSessions}
              aria-label={t('progress', { used: pkg.usedSessions, total: pkg.totalSessions })}
              className="h-2 w-full overflow-hidden rounded-full bg-line"
            >
              <div
                className="h-full bg-brand"
                style={{ width: `${progressPercent(pkg.usedSessions, pkg.totalSessions)}%` }}
              />
            </div>
          </>
        )}
        <div className="flex flex-col gap-1 text-sm text-ink-muted">
          <p>{expiry}</p>
          {pkg.kind === 'time' ? (
            <p>
              {pkg.validDays === null ? t('timeKind') : t('timeKindDays', { days: pkg.validDays })}
            </p>
          ) : null}
          <p className="break-words">{pkg.branchName ?? t('branch.all')}</p>
          {pkg.referencePriceVnd !== null ? (
            <p>{t('price', { amount: formatVnd(pkg.referencePriceVnd) })}</p>
          ) : null}
          <p className="break-words">
            {pkg.createdByName
              ? t('createdBy', { name: pkg.createdByName, date: created })
              : t('createdOn', { date: created })}
          </p>
          {pkg.internalNote ? (
            <p className="break-words">{t('note', { note: pkg.internalNote })}</p>
          ) : null}
          {pkg.cancelReason ? (
            <p className="break-words">{t('cancelReason', { reason: pkg.cancelReason })}</p>
          ) : null}
        </div>
        <Button
          variant="outline"
          className="self-start"
          aria-expanded={open}
          aria-controls={panelId}
          aria-describedby={titleId}
          onClick={() => setOpen((v) => !v)}
        >
          {t('usages.toggle')}
        </Button>
        <UsageHistory customerId={customerId} packageId={pkg.id} open={open} panelId={panelId} />
        {actions ? <div className="flex flex-wrap gap-2">{actions(titleId)}</div> : null}
      </CardContent>
    </Card>
  );
}
