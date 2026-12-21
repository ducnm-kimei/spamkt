'use client';
import { BOOKING_SERVICE_MAX } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { CatalogThumb } from '@/components/ui/catalog-thumb';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Input } from '@/components/ui/input';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import type { components } from '@/lib/api/schema';
import { bookingErrorKey } from '@/lib/booking/access';
import { formatVnd, useServices, useUpdateService } from '@/lib/booking/services';
import { ServiceForm } from './service-form';

type Service = components['schemas']['BookingServiceDto'];

export function ServicesPanel() {
  const t = useTranslations('settings.booking.services');
  const booking = useTranslations('settings.booking');
  const list = useServices();
  const [search, setSearch] = useState('');
  const [status, setStatus] = useState('active');
  const [editing, setEditing] = useState<Service | 'new' | null>(null);
  const searchId = useId();
  const statusId = useId();
  const items = list.data ?? [];
  const active = items.filter((item) => item.status === 'active').length;
  const title = t('title', {
    active,
    max: BOOKING_SERVICE_MAX,
  });
  const visible = items.filter(
    (item) => item.status === status && item.name.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h3">{title}</CardTitle>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            disabled={!list.data || active >= BOOKING_SERVICE_MAX}
            onClick={() => setEditing('new')}
          >
            {t('add')}
          </Button>
          {active >= BOOKING_SERVICE_MAX ? (
            <p className="text-sm text-ink-muted">{t('limit', { max: BOOKING_SERVICE_MAX })}</p>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <div className="flex flex-wrap gap-3">
          <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
            <label htmlFor={searchId} className="text-sm font-medium">
              {t('search')}
            </label>
            <Input
              id={searchId}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </div>
          <div className="flex min-w-0 flex-1 basis-40 flex-col gap-1">
            <label htmlFor={statusId} className="text-sm font-medium">
              {t('status')}
            </label>
            <select
              id={statusId}
              value={status}
              onChange={(event) => setStatus(event.target.value)}
              className="h-11 w-full min-w-0 rounded-control border border-line bg-surface-raised px-3 py-2 text-base text-ink pointer-fine:text-sm focus-visible:outline-3 focus-visible:outline-offset-3 focus-visible:outline-brand"
            >
              <option value="active">{t('active')}</option>
              <option value="archived">{t('archived')}</option>
            </select>
          </div>
        </div>
        {list.isPending ? (
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-32" />
          </div>
        ) : null}
        {list.isError ? (
          <Notice tone="danger" live>
            <div className="flex flex-col items-start gap-2">
              <p>{booking(`errors.${bookingErrorKey(list.error)}`)}</p>
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                {booking('retry')}
              </Button>
            </div>
          </Notice>
        ) : null}
        {list.data && visible.length === 0 ? (
          <p className="py-6 text-sm text-ink-muted">{t('empty')}</p>
        ) : null}
        <ul className="flex min-w-0 flex-col gap-3">
          {visible.map((item) => (
            <li key={item.id} className="min-w-0 rounded-control border border-line p-3">
              <ServiceItem
                item={item}
                onEdit={() => setEditing(item)}
                onReload={() => void list.refetch()}
              />
            </li>
          ))}
        </ul>
        {editing ? (
          <ServiceForm
            service={editing === 'new' ? undefined : editing}
            open
            onClose={() => setEditing(null)}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function ServiceItem({
  item,
  onReload,
  onEdit,
}: Readonly<{ item: Service; onReload: () => void; onEdit: () => void }>) {
  const t = useTranslations('settings.booking.services');
  const booking = useTranslations('settings.booking');
  const { toast } = useToast();
  const update = useUpdateService();
  const [asking, setAsking] = useState(false);
  const errorId = useId();
  const errorKey = update.isError ? bookingErrorKey(update.error) : null;
  const changeStatus = async () => {
    if (update.isPending) return;
    try {
      await update.mutateAsync({
        id: item.id,
        version: item.version,
        status: item.status === 'active' ? 'archived' : 'active',
      });
      setAsking(false);
      toast({ title: booking('saved') });
    } catch {
      setAsking(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-48 items-start gap-3">
          <CatalogThumb imageUrl={item.imageUrl} />
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <h4 className="font-medium break-words">{item.name}</h4>
            <p className="text-sm text-ink-muted">
              {t('minutes', { duration: item.durationMinutes, cleanup: item.cleanupMinutes })}
            </p>
            <div className="flex flex-wrap items-center gap-2">
              {item.requiresDoctor ? <Badge>{t('doctor')}</Badge> : null}
              <span className="text-sm text-ink-muted">
                {t(`kind.${item.resourceKind ?? 'none'}`)}
              </span>
              <span className="text-sm">{formatVnd(item.priceVnd) || t('noPrice')}</span>
            </div>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {item.status === 'active' ? (
            <Button variant="outline" size="sm" disabled={update.isPending} onClick={onEdit}>
              {t('edit')}
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            disabled={update.isPending}
            aria-describedby={errorKey ? errorId : undefined}
            onClick={() => (item.status === 'active' ? setAsking(true) : void changeStatus())}
          >
            {item.status === 'active' ? t('archive') : t('restore')}
          </Button>
        </div>
      </div>
      {errorKey ? <FormError id={errorId}>{booking(`errors.${errorKey}`)}</FormError> : null}
      {errorKey === 'conflict' ? (
        <div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              onReload();
              update.reset();
            }}
          >
            {booking('reload')}
          </Button>
        </div>
      ) : null}
      <ConfirmDialog
        open={asking}
        title={t('archiveTitle')}
        body={t('archiveBody')}
        confirmLabel={t('archive')}
        pending={update.isPending}
        onConfirm={() => void changeStatus()}
        onClose={() => setAsking(false)}
      />
    </div>
  );
}
