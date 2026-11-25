'use client';

import { Suspense } from 'react';
import { ForbiddenPage } from '@/components/app/status-page';
import { Skeleton } from '@/components/ui/skeleton';
import { CampaignListPage } from '@/components/campaign/campaign-list-page';
import { can, useMe } from '@/lib/auth/use-me';

export default function Page() {
  const me = useMe();
  if (me.isPending) return null;
  if (!me.data || !(can(me.data, 'campaign.create') || can(me.data, 'campaign.approve')))
    return <ForbiddenPage />;
  return (
    <Suspense
      fallback={
        <div role="status">
          <Skeleton className="h-12" />
          <Skeleton className="mt-4 h-32" />
        </div>
      }
    >
      <CampaignListPage me={me.data} />
    </Suspense>
  );
}
