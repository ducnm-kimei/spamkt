'use client';

import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { useAuthSession } from '@/lib/auth/auth-provider';
import { bookingErrorKey } from '@/lib/booking/access';
import { useBranchHours, usePutBranchHours } from '@/lib/booking/hours';
import { buildUseShiftsBody, coverageGaps, fetchCoverage } from '@/lib/shift/use-shifts';

type Ask = { people: number; days: number; unknown: boolean };

export function UseShiftsCard({ branchId }: Readonly<{ branchId: string }>) {
  const t = useTranslations('settings.shifts.useShifts');
  const booking = useTranslations('settings.booking');
  const session = useAuthSession();
  const query = useBranchHours(branchId);
  const update = usePutBranchHours(branchId);
  const { toast } = useToast();
  const [checking, setChecking] = useState(false);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [reloaded, setReloaded] = useState(false);
  const data = query.data;
  const busy = update.isPending || checking;
  const errorKey = update.isError ? bookingErrorKey(update.error) : null;

  const put = async (useShifts: boolean) => {
    if (!data || update.isPending) return;
    setReloaded(false);
    try {
      await update.mutateAsync(buildUseShiftsBody(data, useShifts));
      toast({ title: booking('saved') });
      setAsk(null);
    } catch (error) {
      if (bookingErrorKey(error) === 'conflict') {
        setAsk(null);
        setReloaded(true);
        void query.refetch();
      }
    }
  };
  const toggle = async () => {
    if (!data || busy) return;
    update.reset();
    if (data.useShifts) return put(false);
    setChecking(true);
    try {
      const gaps = coverageGaps(await fetchCoverage(session.api(), branchId));
      if (gaps.people > 0 || gaps.days > 0) setAsk({ ...gaps, unknown: false });
      else await put(true);
    } catch {
      setAsk({ people: 0, days: 0, unknown: true });
    } finally {
      setChecking(false);
    }
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {query.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-16" />
        ) : null}
        {query.isError ? (
          <Notice tone="danger" live>
            <p>{booking(`errors.${bookingErrorKey(query.error)}`)}</p>
            <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
              {booking('retry')}
            </Button>
          </Notice>
        ) : null}
        {data ? (
          <>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
              <span id="use-shifts-label" className="text-sm font-medium">
                {t('switch')}
              </span>
              <Button
                role="switch"
                aria-labelledby="use-shifts-label"
                aria-checked={data.useShifts}
                variant={data.useShifts ? 'default' : 'outline'}
                disabled={busy}
                onClick={() => void toggle()}
              >
                {t(data.useShifts ? 'on' : 'off')}
              </Button>
            </div>
            <p className="text-sm text-ink-muted">{t('hint')}</p>
            {reloaded ? <Notice live>{t('reloaded')}</Notice> : null}
            {errorKey && errorKey !== 'conflict' && !ask ? (
              <FormError id="use-shifts-error">{booking(`errors.${errorKey}`)}</FormError>
            ) : null}
            <ConfirmDialog
              open={ask !== null}
              title={t('confirmTitle')}
              body={
                ask?.unknown
                  ? t('confirmUnknown')
                  : t('confirmBody', { people: ask?.people ?? 0, days: ask?.days ?? 0 })
              }
              confirmLabel={t('confirm')}
              pending={update.isPending}
              error={
                ask && errorKey && errorKey !== 'conflict' ? booking(`errors.${errorKey}`) : null
              }
              onConfirm={() => void put(true)}
              onClose={() => {
                setAsk(null);
                update.reset();
              }}
            />
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
