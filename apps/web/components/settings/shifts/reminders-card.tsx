'use client';

import { REMINDER_KINDS } from '@spamkt/shared';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { TemplatesCard } from '@/components/settings/booking/templates-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { bookingErrorKey } from '@/lib/booking/access';
import { usePatchTenantBooking, useTenantBooking } from '@/lib/booking/tenant-booking';

export function RemindersCard() {
  const t = useTranslations('settings.shifts.reminders');
  const booking = useTranslations('settings.booking');
  const query = useTenantBooking(true);
  const update = usePatchTenantBooking();
  const { toast } = useToast();
  const data = query.data;
  const flip = async (kind: (typeof REMINDER_KINDS)[number]) => {
    if (!data || update.isPending) return;
    update.reset();
    try {
      await update.mutateAsync({ reminders: { [kind]: !data.reminders[kind] } });
      toast({ title: booking('saved') });
    } catch {
      // The error is shown below; the switch keeps the server state.
    }
  };
  return (
    <>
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
          {data
            ? REMINDER_KINDS.map((kind) => (
                <div
                  key={kind}
                  className="flex min-w-0 flex-wrap items-center justify-between gap-3"
                >
                  <span id={`reminder-${kind}`} className="text-sm font-medium">
                    {t(kind)}
                  </span>
                  <Button
                    role="switch"
                    aria-labelledby={`reminder-${kind}`}
                    aria-checked={data.reminders[kind]}
                    variant={data.reminders[kind] ? 'default' : 'outline'}
                    disabled={update.isPending}
                    onClick={() => void flip(kind)}
                  >
                    {t(data.reminders[kind] ? 'on' : 'off')}
                  </Button>
                </div>
              ))
            : null}
          {update.isError ? (
            <FormError id="reminders-error">
              {booking(`errors.${bookingErrorKey(update.error)}`)}
            </FormError>
          ) : null}
          <p className="text-sm text-ink-muted">{t('hint')}</p>
        </CardContent>
      </Card>
      <TemplatesCard keys={REMINDER_KINDS} title={t('templatesTitle')} />
    </>
  );
}
