'use client';
// S13-02a; invariants 2, 7: the read-only "Liệu trình" tab. Any failed read hides every number.
import { useState } from 'react';
import { useTranslations } from 'use-intl';
import { PackageCard } from '@/components/packages/package-card';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { matchesFilter, PACKAGE_FILTERS, type PackageFilter } from '@/lib/packages/model';
import { useCustomerPackages } from '@/lib/packages/queries';

export function PackagesTab({ customerId }: Readonly<{ customerId: string }>) {
  const t = useTranslations('customers.packages');
  const packages = useCustomerPackages(customerId);
  const [filter, setFilter] = useState<PackageFilter>('active');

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
    return <EmptyState title={t('emptyTitle')} description={t('empty')} />;
  }
  const shown = list.filter((pkg) => matchesFilter(pkg, filter));
  return (
    <div className="flex flex-col gap-4">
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
      {shown.length === 0 ? (
        <p className="text-sm text-ink-muted">{t('emptyFilter')}</p>
      ) : (
        shown.map((pkg) => <PackageCard key={pkg.id} customerId={customerId} pkg={pkg} />)
      )}
    </div>
  );
}
