'use client';

import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { usePatchTenantBooking, useTenantBooking } from '@/lib/booking/tenant-booking';

type OverlapPolicy = NonNullable<components['schemas']['BookingPatchDto']['overlapPolicy']>;

export function OverlapPolicyCard() {
  const t = useTranslations('settings.booking.overlap');
  const booking = useTranslations('settings.booking');
  const query = useTenantBooking(true);
  const update = usePatchTenantBooking();
  const { toast } = useToast();
  const [asking, setAsking] = useState(false);
  const errorId = useId();
  const data = query.data;
  const on = data?.overlapPolicy === 'staff_override';
  const patch = async (overlapPolicy: OverlapPolicy) => {
    if (update.isPending) return;
    try {
      await update.mutateAsync({ overlapPolicy });
      toast({ title: booking('saved') });
    } catch {
      // The mutation error is rendered below the checkbox; the server's value stays shown.
    } finally {
      setAsking(false);
    }
  };
  const toggle = () => {
    if (!data || update.isPending) return;
    update.reset();
    if (on) void patch('block');
    else setAsking(true);
  };
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        {query.isPending ? (
          <Skeleton role="status" aria-label={t('loading')} className="h-24" />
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
            <label className="flex min-h-11 items-center gap-2 text-sm font-medium">
              <input
                type="checkbox"
                className="size-5 accent-brand"
                checked={on}
                disabled={update.isPending}
                aria-describedby={update.isError ? errorId : undefined}
                onChange={toggle}
              />
              {t('switch')}
            </label>
            <Notice>{t('publicHint')}</Notice>
            {on ? <Notice tone="warning">{t('warning')}</Notice> : null}
            {update.isError ? (
              <FormError id={errorId}>
                {booking(`errors.${bookingErrorKey(update.error)}`)}
              </FormError>
            ) : null}
            {asking ? (
              <ConfirmDialog
                open
                title={t('confirmTitle')}
                body={t('warning')}
                confirmLabel={t('confirm')}
                pending={update.isPending}
                onConfirm={() => void patch('staff_override')}
                onClose={() => setAsking(false)}
              />
            ) : null}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
