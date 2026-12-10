'use client';
import type { BookingSetupChecklist } from '@spamkt/shared';
import Link from 'next/link';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Notice } from '@/components/ui/notice';
import type { Me } from '@/lib/auth/use-me';
import { useSetupChecklist } from '@/lib/booking/checklist';

const anchors = {
  no_opening_hours: '#booking-setup-hours',
  no_service: '#booking-setup-services',
  no_resource: '#booking-setup-resources',
  no_doctor: '#booking-setup-skills',
  no_performer: '#booking-setup-skills',
};
const linkClassName =
  'inline-flex min-h-11 max-w-full items-center rounded-control py-2 font-medium text-brand underline-offset-4 hover:underline focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand';

type ChecklistProps = Readonly<{ branchId: string; me: Me }>;
type ChecklistQuery = ReturnType<typeof useSetupChecklist>;

export function SetupChecklist({
  query,
  ...props
}: ChecklistProps & Readonly<{ query?: ChecklistQuery }>) {
  return query ? (
    <ChecklistCard {...props} query={query} />
  ) : (
    <ConnectedSetupChecklist {...props} />
  );
}

function ConnectedSetupChecklist(props: ChecklistProps) {
  const query = useSetupChecklist(props.branchId);
  return <ChecklistCard {...props} query={query} />;
}

function ChecklistCard({
  branchId,
  me,
  query,
}: ChecklistProps & Readonly<{ query: ChecklistQuery }>) {
  const t = useTranslations('settings.booking.checklist');
  const booking = useTranslations('settings.booking');
  if (query.isPending) return null;
  if (query.isError && !query.data) {
    return (
      <Card>
        <CardContent>
          <Notice tone="danger">
            <p>{t('loadError')}</p>
            <Button
              variant="outline"
              className="mt-2"
              aria-label={t('retryLabel')}
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {booking('retry')}
            </Button>
          </Notice>
        </CardContent>
      </Card>
    );
  }
  if (!query.data || query.data.items.length === 0) return null;
  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle as="h2">{t('title')}</CardTitle>
        <CardDescription>{t('description')}</CardDescription>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <SetupChecklistItems branchId={branchId} me={me} items={query.data.items} />
      </CardContent>
    </Card>
  );
}

export function SetupChecklistItems({
  branchId,
  me,
  items,
}: ChecklistProps & Readonly<{ items: readonly BookingSetupChecklist['items'][number][] }>) {
  const t = useTranslations('settings.booking.checklist');
  const shift = me.permissions['shift.view'];
  const canViewShifts = shift && (shift.all || shift.branchIds.includes(branchId));
  return (
    <>
      <ul className="flex min-w-0 flex-col gap-4 text-sm">
        {items.map((item) => (
          <li key={`${item.code}-${item.resourceKind ?? ''}`} className="min-w-0">
            <p>
              {t(`item.${item.code}`, {
                kind: item.resourceKind
                  ? t(`kind.${item.resourceKind}`)
                  : `${t('kind.room')}/${t('kind.bed')}/${t('kind.machine')}`,
              })}
            </p>
            {item.services.length ? (
              <p className="break-words text-ink-muted">
                {t('affected', { names: item.services.map(({ name }) => name).join(', ') })}
              </p>
            ) : null}
            {item.code === 'no_shift' ? (
              canViewShifts ? (
                <Link href={`/lich-lam-viec?branch=${branchId}`} className={linkClassName}>
                  {t('link.no_shift')}
                </Link>
              ) : (
                <p className="text-ink-muted">{t('noShiftAccess')}</p>
              )
            ) : (
              <a href={anchors[item.code]} className={linkClassName}>
                {t(`link.${item.code}`)}
              </a>
            )}
          </li>
        ))}
      </ul>
      <p className="text-sm text-ink-muted">{t('scopeNote')}</p>
    </>
  );
}
