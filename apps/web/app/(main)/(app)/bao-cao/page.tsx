'use client';

import { Suspense } from 'react';
import { ForbiddenPage } from '@/components/app/status-page';
import { Skeleton } from '@/components/ui/skeleton';
import { ReportPage } from '@/components/reports/report-page';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'report.view')) return <ForbiddenPage />;
  return (
    <Suspense
      fallback={
        <div role="status">
          <Skeleton className="h-12" />
          <Skeleton className="mt-4 h-32" />
        </div>
      }
    >
      <ReportPage me={me.data} />
    </Suspense>
  );
}
