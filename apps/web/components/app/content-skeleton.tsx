'use client';

import { useTranslations } from 'use-intl';
import { Skeleton, SkeletonGroup } from '@/components/ui/skeleton';

export function ContentSkeleton() {
  const t = useTranslations('shell');
  return (
    <SkeletonGroup role="status">
      <span className="sr-only">{t('loading')}</span>
      <div aria-hidden="true">
        <Skeleton className="mb-8 h-[27px] w-[44%] rounded-control" />
        <div className="grid grid-cols-3 gap-5 phone:grid-cols-1">
          {[0, 1, 2].map((card) => (
            <Skeleton key={card} className="h-[170px]" />
          ))}
        </div>
      </div>
    </SkeletonGroup>
  );
}
