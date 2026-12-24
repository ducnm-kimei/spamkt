'use client';

import type { ReactNode } from 'react';
import { useTranslations } from 'use-intl';
import { Button } from '@/components/ui/button';
import { Notice } from '@/components/ui/notice';
import { Skeleton } from '@/components/ui/skeleton';
import { ApiError } from '@/lib/api/client';
import type { Me } from '@/lib/auth/use-me';
import type { ReportFilters } from '@/lib/reports/model';

export const formatDay = (day: string): string => day.split('-').reverse().join('/');

export type BlockProps = Readonly<{ me: Me; filters: ReportFilters }>;

export const forbidden = (error: unknown): boolean =>
  error instanceof ApiError && (error.status === 403 || error.status === 404);

export function Heading({ children }: Readonly<{ children: ReactNode }>) {
  return <h2 className="text-lg font-semibold text-ink">{children}</h2>;
}

export function LoadFailed({ title, retry }: Readonly<{ title: string; retry: () => void }>) {
  const t = useTranslations('reports');
  return (
    <section className="flex flex-col gap-2">
      <Heading>{title}</Heading>
      <Notice tone="danger" live>
        <span className="flex flex-wrap items-center gap-3">
          {t('loadError')}
          <Button variant="ghost" onClick={retry}>
            {t('retry')}
          </Button>
        </span>
      </Notice>
    </section>
  );
}

export function Loading({ title }: Readonly<{ title: string }>) {
  return (
    <section className="flex flex-col gap-2">
      <Heading>{title}</Heading>
      <div role="status">
        <Skeleton className="h-24" />
      </div>
    </section>
  );
}
