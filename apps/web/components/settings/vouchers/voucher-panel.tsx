'use client';
import { VOUCHER_MAX, type Voucher } from '@spamkt/shared';
import { useId, useState } from 'react';
import { useTranslations } from 'use-intl';
import { FormError } from '@/components/auth/auth-card';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { useToast } from '@/components/ui/toast';
import { formatVnd } from '@/lib/booking/services';
import { useUpdateVoucher, useVoucherCatalog, voucherErrorKey } from '@/lib/vouchers/queries';
import { VoucherForm } from './voucher-form';

export function VoucherPanel() {
  const t = useTranslations('settings.vouchers');
  const list = useVoucherCatalog();
  const [status, setStatus] = useState('active');
  const [editing, setEditing] = useState<Voucher | 'new' | null>(null);
  const statusId = useId();
  const items = list.data ?? [];
  const active = items.filter((item) => item.status === 'active').length;
  const visible = items.filter((item) => item.status === status);
  return (
    <Card>
      <CardHeader>
        <CardTitle as="h2">{t('title', { active, max: VOUCHER_MAX })}</CardTitle>
        <p className="text-sm text-ink-muted">{t('description')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={!list.data || active >= VOUCHER_MAX} onClick={() => setEditing('new')}>
            {t('add')}
          </Button>
          {active >= VOUCHER_MAX ? (
            <p className="text-sm text-ink-muted">{t('limit', { max: VOUCHER_MAX })}</p>
          ) : null}
        </div>
      </CardHeader>
      <CardContent className="flex min-w-0 flex-col gap-4">
        <div className="flex min-w-0 flex-col gap-1 sm:max-w-60">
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
        {list.isPending ? (
          <div role="status" aria-label={t('loading')}>
            <Skeleton className="h-32" />
          </div>
        ) : null}
        {list.isError ? (
          <Notice tone="danger" live>
            <div className="flex flex-col items-start gap-2">
              <p>{t(`errors.${voucherErrorKey(list.error)}`)}</p>
              <Button variant="outline" size="sm" onClick={() => void list.refetch()}>
                {t('retry')}
              </Button>
            </div>
          </Notice>
        ) : null}
        {list.data && visible.length === 0 ? (
          <p className="py-6 text-sm text-ink-muted">
            {t(status === 'active' ? 'empty' : 'emptyArchived')}
          </p>
        ) : null}
        <ul className="flex min-w-0 flex-col gap-3">
          {visible.map((item) => (
            <li key={item.id} className="min-w-0 rounded-control border border-line p-3">
              <VoucherItem
                item={item}
                onEdit={() => setEditing(item)}
                onReload={() => void list.refetch()}
              />
            </li>
          ))}
        </ul>
        {editing ? (
          <VoucherForm
            voucher={editing === 'new' ? undefined : editing}
            onClose={() => setEditing(null)}
          />
        ) : null}
      </CardContent>
    </Card>
  );
}

function VoucherItem({
  item,
  onReload,
  onEdit,
}: Readonly<{ item: Voucher; onReload: () => void; onEdit: () => void }>) {
  const t = useTranslations('settings.vouchers');
  const { toast } = useToast();
  const update = useUpdateVoucher();
  const [asking, setAsking] = useState(false);
  const errorId = useId();
  const errorKey = update.isError ? voucherErrorKey(update.error) : null;
  const changeStatus = async () => {
    if (update.isPending) return;
    try {
      await update.mutateAsync({
        id: item.id,
        version: item.version,
        status: item.status === 'active' ? 'archived' : 'active',
      });
      setAsking(false);
      toast({ title: t('saved') });
    } catch {
      setAsking(false);
    }
  };
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
          <h3 className="font-medium break-words">{item.name}</h3>
          <p className="text-sm text-ink-muted">
            {t('terms', {
              face: formatVnd(item.faceValueVnd),
              sale: formatVnd(item.salePriceVnd),
            })}
          </p>
          <p className="text-sm text-ink-muted">
            {item.validDays === null ? t('noExpiry') : t('validDays', { days: item.validDays })}
          </p>
          {item.warnings.includes('SALE_PRICE_ABOVE_FACE_VALUE') ? (
            <p className="text-sm text-warning">{t('priceWarning')}</p>
          ) : null}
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
      {errorKey ? <FormError id={errorId}>{t(`errors.${errorKey}`)}</FormError> : null}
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
            {t('reload')}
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
