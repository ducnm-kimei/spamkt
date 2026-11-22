'use client';

import { Suspense } from 'react';
import { ForbiddenPage } from '@/components/app/status-page';
import { SchedulePage } from '@/components/shifts/schedule-page';
import { Skeleton } from '@/components/ui/skeleton';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !can(me.data, 'shift.view')) return <ForbiddenPage />;
  return (
    <Suspense
      fallback={
        <div role="status">
          <Skeleton className="h-12" />
          <Skeleton className="mt-4 h-32" />
        </div>
      }
    >
      <SchedulePage me={me.data} />
    </Suspense>
  );
}
