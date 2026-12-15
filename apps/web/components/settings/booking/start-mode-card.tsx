'use client';

import { useId } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { usePatchTenantBooking, useTenantBooking } from '@/lib/booking/tenant-booking';

type StartMode = NonNullable<components['schemas']['BookingPatchDto']['startMode']>;
const MODES: readonly StartMode[] = ['step', 'exact'];

export function StartModeCard() {
  const t = useTranslations('settings.booking.startMode');
  const booking = useTranslations('settings.booking');
  const query = useTenantBooking(true);
  const update = usePatchTenantBooking();
  const { toast } = useToast();
  const group = useId();
  const hintId = useId();
  const errorId = useId();
  const data = query.data;
  const patch = async (startMode: StartMode) => {
    if (update.isPending || data?.startMode === startMode) return;
    update.reset();
    try {
      await update.mutateAsync({ startMode });
      toast({ title: booking('saved') });
    } catch {
      // The mutation error is rendered below the group; the server's value stays shown.
    }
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
            <fieldset className="grid min-w-0 gap-2">
              <legend className="mb-2 font-semibold">{t('legend')}</legend>
              {MODES.map((mode) => {
                const hint = `${hintId}-${mode}`;
                return (
                  <label
                    key={mode}
                    className="flex min-h-11 cursor-pointer items-center gap-3 rounded-control border border-line p-3 has-checked:border-brand has-checked:bg-brand-soft"
                  >
                    <input
                      type="radio"
                      className="size-4 shrink-0 accent-brand"
                      name={group}
                      value={mode}
                      checked={data.startMode === mode}
                      disabled={update.isPending}
                      aria-describedby={update.isError ? `${hint} ${errorId}` : hint}
                      onChange={() => void patch(mode)}
                    />
                    <span className="grid min-w-0 gap-1">
                      <span className="font-semibold wrap-break-word">{t(mode)}</span>
                      <span id={hint} className="text-sm text-ink-muted">
                        {t(`${mode}Hint`)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </fieldset>
            {update.isError ? (
              <FormError id={errorId}>
                {booking(`errors.${bookingErrorKey(update.error)}`)}
              </FormError>
            ) : null}
          </>
        ) : null}
      </CardContent>
    </Card>
  );
}
