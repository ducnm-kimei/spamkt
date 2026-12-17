'use client';
// S13-02a; invariants 2, 7: the read-only "Liệu trình" tab. Any failed read hides every number.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { PackageCard } from '@/components/packages/package-card';
import { PackageFormDialog } from '@/components/packages/package-form-dialog';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe } from '@/lib/auth/use-me';
import {
  canEditPackage,
  matchesFilter,
  PACKAGE_FILTERS,
  type CustomerPackage,
  type PackageFilter,
} from '@/lib/packages/model';
import { useCustomerPackages } from '@/lib/packages/queries';

export function PackagesTab({ customerId }: Readonly<{ customerId: string }>) {
  const t = useTranslations('customers.packages');
  const packages = useCustomerPackages(customerId);
  const me = useMe();
  const canWrite = me.data !== undefined && can(me.data, 'customer.package');
  const [filter, setFilter] = useState<PackageFilter>('active');
  const [dialog, setDialog] = useState<
    { kind: 'create' } | { kind: 'edit'; pkg: CustomerPackage } | null
  >(null);
  const createButton = canWrite ? (
    <Button onClick={() => setDialog({ kind: 'create' })}>{t('form.create')}</Button>
  ) : null;
  const dialogs = dialog ? (
    <PackageFormDialog
      customerId={customerId}
      pkg={dialog.kind === 'edit' ? dialog.pkg : undefined}
      onClose={() => setDialog(null)}
    />
  ) : null;

  if (packages.isError) {
    return (
      <Notice tone="danger" live>
        <p className="font-medium">{t('loadError')}</p>
        <Button variant="outline" className="mt-2" onClick={() => void packages.refetch()}>
          {t('retry')}
        </Button>
      </Notice>
    );
  }
  if (!packages.complete) {
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">{t('loading')}</span>
        <Skeleton className="h-32" />
        <Skeleton className="h-32" />
      </div>
    );
  }
  const list = (packages.data?.pages ?? []).flatMap((page) => page.items);
  if (list.length === 0) {
    return (
      <>
        <EmptyState
          title={t('emptyTitle')}
          description={t('empty')}
          actions={createButton ?? undefined}
        />
        {dialogs}
      </>
    );
  }
  const shown = list.filter((pkg) => matchesFilter(pkg, filter));
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div role="group" aria-label={t('filter.label')} className="flex flex-wrap gap-2">
          {PACKAGE_FILTERS.map((key) => (
            <Button
              key={key}
              variant={filter === key ? 'default' : 'outline'}
              aria-pressed={filter === key}
              onClick={() => setFilter(key)}
            >
              {t(`filter.${key}`)}
            </Button>
          ))}
        </div>
        {createButton}
      </div>
      {shown.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('emptyFilter')}</p>
      ) : (
        shown.map((pkg) => (
          <PackageCard
            key={pkg.id}
            customerId={customerId}
            pkg={pkg}
            actions={(titleId) =>
              canWrite && canEditPackage(pkg) ? (
                <Button
                  variant="outline"
                  aria-describedby={titleId}
                  onClick={() => setDialog({ kind: 'edit', pkg })}
                >
                  {t('form.edit')}
                </Button>
              ) : null
            }
          />
        ))
      )}
      {dialogs}
    </div>
  );
}
